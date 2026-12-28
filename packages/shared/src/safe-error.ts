/**
 * message を log に出してよい例外。
 * 継承する側は、入力や秘密情報を message に含めないことを約束する。
 */
export class SafeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}
