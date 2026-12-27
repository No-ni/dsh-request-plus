/** Keep teardown alive until completion or a diagnostic deadline. */
export async function disposeHostContexts(contexts, { timeoutMs = 45000, log = console.log } = {}) {
  const failures = [];
  for (const [index, ctx] of contexts.splice(0).reverse().entries()) {
    const label = "dispose host context " + (index + 1);
    let deadline;
    log("  RUN " + label);
    try {
      await Promise.race([
        Promise.resolve().then(() => ctx.fiber.dispose()),
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error(label + " timed out after " + timeoutMs + " ms")), timeoutMs);
        }),
      ]);
    } catch (error) {
      failures.push(error);
      log("  FAIL " + label + ": " + error.message);
    } finally { clearTimeout(deadline); }
  }
  if (failures.length) throw new AggregateError(failures, "host cleanup failed: " + failures.map(error => error.message).join("; "));
}
