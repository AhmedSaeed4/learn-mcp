/** Each new request invalidates any earlier result for the same view. */
export function createLatestRequest() {
  let latest = 0;
  return () => {
    const current = ++latest;
    return () => current === latest;
  };
}
