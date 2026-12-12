(() => {
  const current = new URL(window.location.href);
  const target = new URL('index.html', current);
  const params = new URLSearchParams({ case: current.searchParams.get('case') ?? '' });
  for (const name of ['check', 'execution']) {
    const value = current.searchParams.get(name);
    if (value) params.set(name, value);
  }
  // A fragment also opens the table on servers that still redirect URLs with a case query.
  target.hash = params.toString();
  window.location.replace(target.href);
})();
