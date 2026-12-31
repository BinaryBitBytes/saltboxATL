export class ConflictError extends Error {
  status = 409;
  code = "conflict";

  constructor(message = "This inventory line changed. Reload and try again.") {
    super(message);
    this.name = "ConflictError";
  }
}

export class DuplicateInventoryError extends Error {
  status = 409;
  code = "duplicate-inventory";

  constructor(message: string) {
    super(message);
    this.name = "DuplicateInventoryError";
  }
}

export class CorruptStoreError extends Error {
  status = 409;
  code = "corrupt-store";

  constructor(message: string) {
    super(message);
    this.name = "CorruptStoreError";
  }
}
