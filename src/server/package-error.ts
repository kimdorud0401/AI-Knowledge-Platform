export class PackageError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
    public readonly title = 'Knowledge package request failed',
  ) {
    super(message);
    this.name = 'PackageError';
  }
}
