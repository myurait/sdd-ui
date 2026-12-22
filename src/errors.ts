/**
 * Domain error indicating a command or operation could not be completed.
 * Its message is intended to be presented directly to the user.
 */
export class SddUiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SddUiError";
  }
}
