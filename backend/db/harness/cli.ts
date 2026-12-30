export function argValue(flag: string, argv = process.argv.slice(2)): string | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  return argv[index + 1];
}

export function hasFlag(flag: string, argv = process.argv.slice(2)): boolean {
  return argv.includes(flag);
}

export function positionalArg(argv = process.argv.slice(2)): string | undefined {
  return argv.find((value) => !value.startsWith("-"));
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function fail(message: string, details?: unknown): never {
  printJson({
    ok: false,
    error: message,
    details: details ?? undefined,
  });
  process.exit(1);
}
