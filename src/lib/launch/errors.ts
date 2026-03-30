export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function reportAndExit(error: unknown): void {
  console.error(errorMessage(error));
  process.exitCode = 1;
}
