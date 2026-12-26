export class PlanError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
    Object.assign(this, details, { name: details.name ?? 'PlanError' });
  }
}
