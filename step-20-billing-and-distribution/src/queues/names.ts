export function queueNames(workerName: string) {
  const orderImports = `${workerName}-order-imports`;
  const events = `${workerName}-events`;
  return {
    orderImports,
    orderImportsDlq: `${orderImports}-dlq`,
    events,
    eventsDlq: `${events}-dlq`,
  };
}
