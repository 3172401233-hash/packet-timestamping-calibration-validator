export class ValidationError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'ValidationError';
    this.issues = issues;
  }
}

export function formatValidationError(error) {
  if (!(error instanceof ValidationError)) return error?.message ?? String(error);
  const lines = [error.message];
  for (const issue of error.issues) {
    lines.push(`  - ${issue.path}: ${issue.message}`);
  }
  return lines.join('\n');
}
