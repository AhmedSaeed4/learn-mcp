export function queueNames(workerName: string) {
  const csvImports = `${workerName}-csv-imports`;
  return {
    csvImports,
    csvImportsDlq: `${csvImports}-dlq`,
  };
}
