/** Unity assembly definition: standard fields, named after the file. */
export const ASMDEF_BODY = `{
  "name": "$NAME$",
  "rootNamespace": "",
  "references": [$END$],
  "includePlatforms": [],
  "excludePlatforms": [],
  "allowUnsafeCode": false,
  "overrideReferences": false,
  "precompiledReferences": [],
  "autoReferenced": true,
  "defineConstraints": [],
  "versionDefines": [],
  "noEngineReferences": false
}
`;

/** Unity assembly reference: references an assembly by name (`$NAME$` by default). */
export const ASMREF_BODY = `{
  "reference": "$NAME$"$END$
}
`;
