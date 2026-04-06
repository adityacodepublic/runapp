import assert from "node:assert/strict";
import { buildWindowLaunchArgs } from "../src/lib/launch/window-args.js";
import { normalizeBrowserConfig } from "../src/lib/launch/validation.js";

function testShorthandAppWindow(): void {
  const normalized = normalizeBrowserConfig(
    {
      args: ["--incognito"],
      windows: ["http://localhost:3000"],
    },
    "browser",
  );

  assert.equal(normalized.windows.length, 1);
  const window = normalized.windows[0];
  assert.equal(window.mode, "app");
  assert.deepEqual(window.targets, ["http://localhost:3000/"]);
  assert.deepEqual(buildWindowLaunchArgs(window), [
    "--incognito",
    "--app=http://localhost:3000/",
  ]);
}

function testBrowserTabsForceNewWindow(): void {
  const normalized = normalizeBrowserConfig(
    {
      windows: [
        {
          mode: "browser",
          urls: ["https://example.com", "https://news.ycombinator.com"],
        },
      ],
    },
    "browser",
  );

  const window = normalized.windows[0];
  assert.equal(window.mode, "browser");
  assert.deepEqual(window.targets, [
    "https://example.com/",
    "https://news.ycombinator.com/",
  ]);
  assert.deepEqual(buildWindowLaunchArgs(window), [
    "--new-window",
    "https://example.com/",
    "https://news.ycombinator.com/",
  ]);
}

function testBrowserKeepsExplicitArgs(): void {
  const normalized = normalizeBrowserConfig(
    {
      windows: [
        {
          mode: "browser",
          url: "https://example.com",
          args: ["--new-window", "https://already-provided.example"],
        },
      ],
    },
    "browser",
  );

  const window = normalized.windows[0];
  assert.deepEqual(buildWindowLaunchArgs(window), [
    "--new-window",
    "https://already-provided.example",
  ]);
}

function testAppModeSingleUrlRule(): void {
  assert.throws(
    () =>
      normalizeBrowserConfig(
        {
          windows: [
            {
              mode: "app",
              urls: ["http://localhost:3000", "http://localhost:3001"],
            },
          ],
        },
        "browser",
      ),
    /app mode supports exactly one URL/i,
  );
}

function testExclusiveUrlFieldsRule(): void {
  assert.throws(
    () =>
      normalizeBrowserConfig(
        {
          windows: [
            {
              mode: "browser",
              url: "https://example.com",
              urls: ["https://another.example"],
            },
          ],
        },
        "browser",
      ),
    /exactly one of 'url' or 'urls'/i,
  );

  assert.throws(
    () =>
      normalizeBrowserConfig(
        {
          windows: [
            {
              mode: "browser",
            },
          ],
        },
        "browser",
      ),
    /exactly one of 'url' or 'urls'/i,
  );
}

function run(): void {
  testShorthandAppWindow();
  testBrowserTabsForceNewWindow();
  testBrowserKeepsExplicitArgs();
  testAppModeSingleUrlRule();
  testExclusiveUrlFieldsRule();
  console.log("All browser window combination tests passed.");
}

run();
