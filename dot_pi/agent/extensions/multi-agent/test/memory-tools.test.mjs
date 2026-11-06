import assert from "node:assert/strict";
import test from "node:test";
import { evaluateParentToolCall } from "../parent-guard.mjs";

test("native inventory and reconcile route to memory validators without project effects", async () => {
  let authorizations = 0;
  const options = {
    cwd: "/fixture",
    env: {},
    mode: "strict",
    branch: [],
    authorizeParent: async () => {
      authorizations++;
      return false;
    },
  };
  for (const toolName of [
    "memory_search",
    "memory_save",
    "memory_inventory",
    "memory_reconcile",
  ]) {
    assert.equal(
      await evaluateParentToolCall({ toolName, input: {} }, options),
      undefined,
    );
  }
  assert.equal(authorizations, 0);
  assert.equal(
    (
      await evaluateParentToolCall(
        {
          toolName: "write",
          input: { path: "/fixture/arbitrary", content: "x" },
        },
        options,
      )
    )?.block,
    true,
  );
  assert.equal(
    (
      await evaluateParentToolCall(
        {
          toolName: "memory_execute_sql",
          input: { sql: "DELETE FROM memories" },
        },
        options,
      )
    )?.block,
    true,
  );
});
