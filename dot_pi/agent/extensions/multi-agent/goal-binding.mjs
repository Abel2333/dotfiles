const MAX_UTF8_BYTES_PER_CODE_POINT = 4;

/**
 * Define the public and persisted text budgets for one frozen goal binding.
 *
 * Character limits use Unicode code points. Byte limits independently bound
 * persisted payload size while allowing every value admitted by its code-point
 * limit, including four-byte supplementary characters.
 */
export const GOAL_BINDING_LIMITS = Object.freeze({
  assignmentCodePoints: 1024,
  assignmentUtf8Bytes: 1024 * MAX_UTF8_BYTES_PER_CODE_POINT,
  constraintCodePoints: 256,
  completionConditionCodePoints: 256,
  constraintItems: 8,
  completionConditionItems: 8,
  constraintTotalUtf8Bytes: 8 * 256 * MAX_UTF8_BYTES_PER_CODE_POINT,
  completionConditionTotalUtf8Bytes: 8 * 256 * MAX_UTF8_BYTES_PER_CODE_POINT,
  requirementIds: 16,
});

/**
 * Count Unicode code points rather than UTF-16 code units.
 *
 * @param {string} value Text to count.
 * @returns {number} The number of Unicode code points; one supplementary emoji counts once.
 */
export function codePointLength(value) {
  return Array.from(value).length;
}

/**
 * Normalize one required goal-binding text value against shared character and byte limits.
 *
 * @param {unknown} value Candidate text.
 * @param {{label: string, maxCodePoints: number, maxUtf8Bytes: number}} options Validation labels and limits.
 * @returns {string} Trimmed validated text.
 * @throws {Error} When the value is blank, non-text, or exceeds either budget.
 */
export function normalizeGoalBindingText(value, options) {
  const { label, maxCodePoints, maxUtf8Bytes } = options;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a non-empty string`);
  }
  const text = value.trim();
  if (!text) throw new Error(`${label} must be a non-empty string`);
  if (codePointLength(text) > maxCodePoints) {
    throw new Error(`${label} must be at most ${maxCodePoints} Unicode code points`);
  }
  if (Buffer.byteLength(text, "utf8") > maxUtf8Bytes) {
    throw new Error(`${label} must be at most ${maxUtf8Bytes} UTF-8 bytes`);
  }
  return text;
}

/**
 * Normalize one bounded list of frozen goal-binding text values.
 *
 * @param {unknown} value Candidate list.
 * @param {{label: string, minimum?: number, maxItems: number, maxCodePoints: number, totalUtf8Bytes: number}} options Validation labels and limits.
 * @returns {string[]} Trimmed validated values.
 * @throws {Error} When list cardinality, item character limits, or total byte budget are exceeded.
 */
export function normalizeGoalBindingTextList(value, options) {
  const {
    label,
    minimum = 0,
    maxItems,
    maxCodePoints,
    totalUtf8Bytes,
  } = options;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length < minimum) {
    throw new Error(`${label} must contain at least ${minimum} item${minimum === 1 ? "" : "s"}`);
  }
  if (value.length > maxItems) {
    throw new Error(`${label} may contain at most ${maxItems} items`);
  }
  const values = value.map((item, index) =>
    normalizeGoalBindingText(item, {
      label: `${label}[${index}]`,
      maxCodePoints,
      maxUtf8Bytes: maxCodePoints * MAX_UTF8_BYTES_PER_CODE_POINT,
    }),
  );
  const total = values.reduce(
    (sum, item) => sum + Buffer.byteLength(item, "utf8"),
    0,
  );
  if (total > totalUtf8Bytes) {
    throw new Error(`${label} must total at most ${totalUtf8Bytes} UTF-8 bytes`);
  }
  return values;
}
