// Emits one JSON line per finished test. It runs in the test runner's parent process,
// so anything the code under test prints arrives as a separate event and cannot fake a result line.
export default async function* reporter(source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite') continue;
    yield JSON.stringify({
      name: data.name,
      file: data.file ?? '',
      passed: type === 'test:pass' && data.skip === undefined && data.todo === undefined,
      error: type === 'test:fail' ? String(data.details?.error?.cause?.message ?? data.details?.error?.message ?? '').slice(0, 600) : undefined,
    }) + '\n';
  }
}
