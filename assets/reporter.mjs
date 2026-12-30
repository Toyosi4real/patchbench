// Emits one JSON line per finished test. It runs in the test runner's parent process,
// so anything the code under test prints arrives as a separate event and cannot fake a result line.
export default async function* reporter(source) {
  let stderr = '';
  for await (const { type, data } of source) {
    if (type === 'test:stderr') { stderr = (stderr + data.message).slice(-20_000); continue; }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite') continue;
    // The process that ran the test file failed as a whole, so some tests may never have reported. This says why.
    const { exitCode, signal } = data.details?.error ?? {};
    if (data.nesting === 0 && data.name.endsWith('.test.mjs') && (exitCode !== undefined || signal)) {
      const reason = /^(?:FATAL ERROR|(?:\w+ )?\w*Error)\b.*$/m.exec(stderr)?.[0] ?? (signal ? `stopped by ${signal}` : `ended early with exit code ${exitCode}`);
      stderr = '';
      yield JSON.stringify({ crash: reason.slice(0, 300) }) + '\n';
      continue;
    }
    yield JSON.stringify({
      name: data.name,
      file: data.file ?? '',
      passed: type === 'test:pass' && data.skip === undefined && data.todo === undefined,
      error: type === 'test:fail' ? String(data.details?.error?.cause?.message ?? data.details?.error?.message ?? '').slice(0, 600) : undefined,
    }) + '\n';
  }
  // Once a test has reported, Node says nothing when the process dies later, except on its error output.
  const fatal = /^FATAL ERROR\b.*$/m.exec(stderr)?.[0];
  if (fatal) yield JSON.stringify({ crash: fatal.slice(0, 300) }) + '\n';
}
