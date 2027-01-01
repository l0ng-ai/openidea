//! Databases, collections, indexes and the fields a sample of documents has.

use super::{MongoPool, mongo_err};
use crate::{ColumnInfo, DbKeyKind, DbTableKind, IndexInfo, MAX_META_ROWS, TableDetails, TableInfo};
use futures::TryStreamExt;
use ide_core::IdeResult;
use mongodb::{
    Database, IndexModel,
    bson::{Bson, Document, doc},
    error::{Error, ErrorKind},
};
use std::{collections::HashMap, time::Duration};

const SYSTEM_DATABASES: &[&str] = &["admin", "config", "local"];
/// Documents read to infer the fields of a collection.
const SAMPLE: i32 = 100;
const SAMPLE_TIME: Duration = Duration::from_secs(5);
/// Documents used as maps can have a different key each; the tree stays usable.
const MAX_FIELDS: usize = 1000;

const NAMESPACE_NOT_FOUND: i32 = 26;
const NOT_SUPPORTED_ON_VIEW: i32 = 166;
const MAX_TIME_EXPIRED: i32 = 50;

pub(crate) async fn databases(pool: &MongoPool, system: bool) -> IdeResult<Vec<String>> {
    let mut names = pool.client.list_database_names().await.map_err(mongo_err)?;
    names.retain(|n| system || *n == pool.database || !SYSTEM_DATABASES.contains(&n.as_str()));
    names.sort_unstable();
    Ok(names)
}

pub(crate) async fn collections(pool: &MongoPool, database: &str) -> IdeResult<Vec<TableInfo>> {
    // With both flags a user who may read only some collections still gets those.
    let command = doc! { "listCollections": 1, "nameOnly": true, "authorizedCollections": true };
    let mut cursor = pool.client.database(database).run_cursor_command(command).await.map_err(mongo_err)?;
    let mut out = Vec::new();
    while let Some(c) = cursor.try_next().await.map_err(mongo_err)? {
        let Ok(name) = c.get_str("name") else { continue };
        // Storage behind time series collections and view definitions.
        if name.starts_with("system.buckets.") || name == "system.views" {
            continue;
        }
        let kind = if c.get_str("type").is_ok_and(|t| t == "view") { DbTableKind::View } else { DbTableKind::Table };
        out.push(TableInfo { name: name.to_owned(), kind, comment: None, parent: None, generated: false });
        if out.len() >= MAX_META_ROWS {
            break;
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

pub(crate) async fn details(pool: &MongoPool, database: &str, collection: &str) -> IdeResult<TableDetails> {
    let db = pool.client.database(database);
    let (indexes, view) = match indexes(&db, collection).await {
        Ok(indexes) => (indexes, false),
        Err(e) if code(&e) == Some(NOT_SUPPORTED_ON_VIEW) => (Vec::new(), true),
        Err(e) if code(&e) == Some(NAMESPACE_NOT_FOUND) => (Vec::new(), false),
        Err(e) => return Err(mongo_err(e)),
    };
    let columns = match fields(&db, collection, view).await {
        Ok(columns) => columns,
        // A view can be slow to compute; what else is known of it still shows.
        Err(e) if code(&e) == Some(MAX_TIME_EXPIRED) => {
            tracing::warn!("sampling {database}.{collection} took too long");
            Vec::new()
        }
        Err(e) => return Err(mongo_err(e)),
    };
    Ok(TableDetails { columns, indexes, ..Default::default() })
}

fn code(e: &Error) -> Option<i32> {
    match e.kind.as_ref() {
        ErrorKind::Command(c) => Some(c.code),
        _ => None,
    }
}

async fn indexes(db: &Database, collection: &str) -> Result<Vec<IndexInfo>, Error> {
    let models: Vec<IndexModel> = db.collection::<Document>(collection).list_indexes().await?.try_collect().await?;
    Ok(models.into_iter().map(index_info).collect())
}

fn index_info(model: IndexModel) -> IndexInfo {
    let options = model.options.unwrap_or_default();
    let name = options.name.unwrap_or_default();
    let primary = name == "_id_";
    let columns = match options.weights {
        // A text index is keyed by internal fields; its weights name the indexed ones.
        Some(weights) => {
            let own = model.keys.keys().filter(|k| !k.starts_with("_fts")).cloned();
            own.chain(weights.keys().cloned()).collect()
        }
        None => model.keys.keys().cloned().collect(),
    };
    IndexInfo {
        unique: primary || options.unique.unwrap_or_default(),
        key: primary.then_some(DbKeyKind::Primary),
        name,
        columns,
    }
}

async fn fields(db: &Database, collection: &str, view: bool) -> Result<Vec<ColumnInfo>, Error> {
    // `$sample` on a view may compute the whole view first.
    let stage = if view {
        doc! { "$limit": SAMPLE }
    } else {
        doc! { "$sample": { "size": SAMPLE } }
    };
    let mut cursor = db.collection::<Document>(collection).aggregate([stage]).max_time(SAMPLE_TIME).await?;
    let mut fields = Fields::default();
    while let Some(document) = cursor.try_next().await? {
        fields.add(&document);
    }
    Ok(fields.columns())
}

struct Field {
    name: String,
    /// Documents that have a value for it, null not counted.
    present: usize,
    /// The types of those values, with how many have each.
    types: Vec<(&'static str, usize)>,
}

/// The top-level fields of the documents seen so far.
#[derive(Default)]
struct Fields {
    documents: usize,
    /// In the order first seen.
    seen: Vec<Field>,
    at: HashMap<String, usize>,
}

impl Fields {
    fn add(&mut self, document: &Document) {
        self.documents += 1;
        for (name, value) in document {
            let i = match self.at.get(name) {
                Some(i) => *i,
                None if self.seen.len() >= MAX_FIELDS => continue,
                None => {
                    self.at.insert(name.clone(), self.seen.len());
                    self.seen.push(Field { name: name.clone(), present: 0, types: Vec::new() });
                    self.seen.len() - 1
                }
            };
            let Some(ty) = type_name(value) else { continue };
            let Field { present, types, .. } = &mut self.seen[i];
            *present += 1;
            match types.iter_mut().find(|(t, _)| *t == ty) {
                Some((_, n)) => *n += 1,
                None => types.push((ty, 1)),
            }
        }
    }

    fn columns(self) -> Vec<ColumnInfo> {
        let documents = self.documents;
        self.seen
            .into_iter()
            .map(|Field { name, present, mut types }| {
                // The most common type first; stable, so equal ones stay as first seen.
                types.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
                let types: Vec<_> = types.into_iter().map(|(t, _)| t).collect();
                ColumnInfo {
                    data_type: if types.is_empty() { "null".into() } else { types.join(" | ") },
                    nullable: present < documents,
                    primary_key: name == "_id",
                    name,
                    default: None,
                    comment: None,
                    default_constraint: None,
                    generation: None,
                }
            })
            .collect()
    }
}

/// The `$type` alias of a value; `None` for null.
fn type_name(value: &Bson) -> Option<&'static str> {
    Some(match value {
        Bson::Null | Bson::Undefined => return None,
        Bson::Double(_) => "double",
        Bson::String(_) => "string",
        Bson::Document(_) => "object",
        Bson::Array(_) => "array",
        Bson::Binary(_) => "binData",
        Bson::ObjectId(_) => "objectId",
        Bson::Boolean(_) => "bool",
        Bson::DateTime(_) => "date",
        Bson::RegularExpression(_) => "regex",
        Bson::DbPointer(_) => "dbPointer",
        Bson::JavaScriptCode(_) => "javascript",
        Bson::JavaScriptCodeWithScope(_) => "javascriptWithScope",
        Bson::Symbol(_) => "symbol",
        Bson::Int32(_) => "int",
        Bson::Timestamp(_) => "timestamp",
        Bson::Int64(_) => "long",
        Bson::Decimal128(_) => "decimal",
        Bson::MinKey => "minKey",
        Bson::MaxKey => "maxKey",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::options::IndexOptions;

    #[test]
    fn fields_merge_documents_of_different_shapes() {
        let mut fields = Fields::default();
        for d in [
            doc! { "_id": 1, "name": "a", "age": 3 },
            doc! { "_id": 2, "name": Bson::Null, "age": "x", "tags": ["t"] },
            doc! { "_id": 3, "name": "c", "age": "y", "gone": Bson::Null },
        ] {
            fields.add(&d);
        }
        let columns: Vec<_> =
            fields.columns().into_iter().map(|c| (c.name, c.data_type, c.nullable, c.primary_key)).collect();
        let expected = [
            ("_id", "int", false, true),
            ("name", "string", true, false),
            ("age", "string | int", false, false),
            ("tags", "array", true, false),
            ("gone", "null", true, false),
        ];
        assert_eq!(columns, expected.map(|(n, t, null, pk)| (n.to_owned(), t.to_owned(), null, pk)));
    }

    #[test]
    fn documents_used_as_maps_do_not_flood_the_tree() {
        let mut fields = Fields::default();
        for i in 0..MAX_FIELDS + 50 {
            fields.add(&doc! { format!("k{i}"): 1 });
        }
        assert_eq!(fields.columns().len(), MAX_FIELDS);
    }

    #[test]
    fn a_text_index_lists_the_fields_it_searches() {
        let model = IndexModel::builder()
            .keys(doc! { "shop": 1, "_fts": "text", "_ftsx": 1 })
            .options(IndexOptions::builder().name("t".to_owned()).weights(doc! { "title": 1, "body": 2 }).build())
            .build();
        assert_eq!(index_info(model).columns, ["shop", "title", "body"]);
    }
}
