import assert from "node:assert/strict";
import test from "node:test";

import { filterAndRedactTab, isDomainExcluded } from "../dist/shared/filter.js";
import { normalizeDomains } from "../dist/shared/settings.js";

test("excludes incognito and internal browser URLs", () => {
  assert.equal(
    filterAndRedactTab({ incognito: true, url: "https://example.com", windowId: 1 }, "t1"),
    null
  );
  assert.equal(
    filterAndRedactTab({ incognito: false, url: "chrome://settings", windowId: 1 }, "t2"),
    null
  );
  assert.equal(
    filterAndRedactTab({ incognito: false, url: "file:///etc/passwd", windowId: 1 }, "t3"),
    null
  );
});

test("excludes sensitive auth paths and redacts sensitive query params", () => {
  assert.equal(
    filterAndRedactTab(
      { incognito: false, url: "https://auth.example.com/oauth/callback?code=123", windowId: 1 },
      "t4"
    ),
    null
  );

  const redacted = filterAndRedactTab(
    {
      incognito: false,
      url: "https://app.example.com/view?token=secret123&page=2",
      title: "App View",
      pinned: false,
      windowId: 1,
    },
    "t5"
  );
  assert.ok(redacted);
  assert.equal(redacted.hostname, "app.example.com");
  assert.equal(redacted.url, "https://app.example.com/view?token=%5BREDACTED%5D&page=2");
});

test("enforces excludedDomains for exact and subdomains", () => {
  const excluded = normalizeDomains(["https://Mail.Google.com/inbox", "corp.internal"]);
  assert.deepEqual(excluded, ["corp.internal", "mail.google.com"]);
  assert.equal(isDomainExcluded("mail.google.com", excluded), true);
  assert.equal(isDomainExcluded("sub.corp.internal", excluded), true);
  assert.equal(isDomainExcluded("docs.google.com", excluded), false);

  assert.equal(
    filterAndRedactTab(
      { incognito: false, url: "https://mail.google.com/mail/u/0/", windowId: 1 },
      "t6",
      excluded
    ),
    null
  );
});
