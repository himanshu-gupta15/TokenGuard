/**
 * The e2e `test`: like Playwright's, but a test fails if the page logged a Content-Security-
 * Policy violation, so a header change cannot silently break a page.
 */
import { expect, test as base } from "@playwright/test";

export const test = base.extend<{ cspGuard: void }>({
  cspGuard: [
    async ({ context }, use) => {
      const violations: string[] = [];
      context.on("console", (msg) => {
        const text = msg.text();
        if (/Content Security Policy|Refused to (load|execute|connect|frame|apply)/i.test(text)) violations.push(text);
      });
      await use();
      expect(violations, "CSP violations").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
