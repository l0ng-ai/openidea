import { graphql, repoVariables } from "../api/client";
import type { GHActor, GHConnection, GHLabel, GHRepositoryCoordinates, GHUser } from "../api/types";
import { isExactIssueNumberQuery, issueSearchQuery, type IssueSearchValue } from "./model";

export interface IssueRow {
  id?: string;
  url?: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  createdAt?: string;
  updatedAt?: string;
  author?: GHActor | null;
  labels?: { nodes: GHLabel[] };
  assignees?: { nodes: GHUser[] };
  comments?: { totalCount: number };
}

export interface IssueComment {
  id: string;
  author: GHActor | null;
  body: string;
  createdAt: string;
}

interface Issue extends Pick<IssueRow, "number" | "title" | "state">, IssueComment {
  url: string;
  locked: boolean;
  labels: { nodes: { name: string; color: string }[] };
  assignees: { nodes: { login: string }[] };
  comments: GHConnection<IssueComment>;
}

const rowFields = `
  id
  url
  number
  title
  state
  createdAt
  updatedAt
  author {
    ...actor
  }
  assignees(first: 100) {
    nodes {
      ...user
    }
  }
  labels(first: 100) {
    nodes {
      ...labelInfo
    }
  }
  comments(first: 0) {
    totalCount
  }
`;
const pageInfo = "pageInfo { hasNextPage endCursor }";
const numbered = `query($repoOwner:String!, $repoName:String!, $number:Int!) {
  repository(owner:$repoOwner,name:$repoName) {
    issueOrPullRequest(number:$number) { __typename ... on Issue { ${rowFields} } }
  }
}`;
const search = `query($query:String!, $cursor:String) {
  search(first:50, after:$cursor, type:ISSUE, query:$query) {
    nodes { ... on Issue { ${rowFields} } }
    ${pageInfo}
  }
}`;

export async function issueList(repo: GHRepositoryCoordinates, filter: IssueSearchValue, cursor: string | null) {
  const term = filter.searchQuery?.trim() ?? "";
  if (isExactIssueNumberQuery(term)) {
    const number = Number(term.slice(1));
    if (!number || number > 2147483647) return { items: [], next: null };
    const data = await graphql<{
      repository: { issueOrPullRequest: (IssueRow & { __typename: string }) | null } | null;
    }>(numbered, { ...repoVariables(repo), number });
    const row = data.repository?.issueOrPullRequest;
    return { items: row?.__typename === "Issue" ? [row] : [], next: null };
  }
  const query = issueSearchQuery(repo, filter);
  const page = (await graphql<{ search: GHConnection<IssueRow | null> }>(search, { query, cursor })).search;
  return {
    items: (page?.nodes ?? []).filter((row): row is IssueRow => Boolean(row?.number)),
    next: page?.pageInfo.hasNextPage && page.pageInfo.endCursor ? page.pageInfo.endCursor : null,
  };
}

const details = `query($repoOwner:String!, $repoName:String!, $number:Int!, $cursor:String) {
  repository(owner:$repoOwner,name:$repoName) {
    issue(number:$number) {
      number title state id url body createdAt locked
      author {
        ...actorInfo
      }
      labels(first:100) { nodes { name color } }
      assignees(first:100) { nodes { login } }
      comments(first:50, after:$cursor) {
        nodes {
          id body createdAt
          author {
            ...actorInfo
          }
        }
        ${pageInfo}
      }
    }
  }
}`;

export async function issueDetails(repo: GHRepositoryCoordinates, number: number, cursor: string | null) {
  const data = await graphql<{ repository: { issue: Issue | null } | null }>(details, {
    ...repoVariables(repo),
    number,
    cursor,
  });
  const raw = data.repository?.issue;
  const issue = raw
    ? {
        ...raw,
        comments: {
          ...raw.comments,
          nodes: raw.comments.nodes.filter((comment): comment is IssueComment => Boolean(comment?.id)),
        },
      }
    : null;
  return {
    items: issue ? [issue] : [],
    next:
      issue?.comments.pageInfo.hasNextPage && issue.comments.pageInfo.endCursor
        ? issue.comments.pageInfo.endCursor
        : null,
  };
}

export async function postIssueComment(id: string, body: string) {
  const result = await graphql<{ addComment: { commentEdge: { node: IssueComment } } }>(
    `
      mutation ($id: ID!, $body: String!) {
        addComment(input: { subjectId: $id, body: $body }) {
          commentEdge {
            node {
              id
              body
              createdAt
              author {
                ...actorInfo
              }
            }
          }
        }
      }
    `,
    { id, body },
  );
  return result.addComment.commentEdge.node;
}
