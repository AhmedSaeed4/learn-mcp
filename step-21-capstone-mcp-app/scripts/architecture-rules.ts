export function isAuthorityIdProperty(name: string): boolean {
  const snakeCase = name
    .replace(/IDs(?=$|[^a-z])/g, "Ids")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-z0-9]+/gi, "_")
    .toLowerCase();
  return /(?:^|_)(?:org|organization|tenant|company|user)_?ids?(?:_|$)/.test(snakeCase);
}
