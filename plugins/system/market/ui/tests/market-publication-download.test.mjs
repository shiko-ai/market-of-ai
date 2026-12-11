import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/components/MarketPublicationPanel.tsx", import.meta.url))],
  bundle: true, platform: "browser", format: "esm", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const { PublicationDownloadButton, downloadForReview, publicationDiskIssues } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
const identity = { dev: "42", ino: "86", parentDev: "42", parentIno: "85" };

test("the download button opens a directory chooser and invokes only saveFiles after selection", async () => {
  const calls = [], saved = [];
  const method = "market.publish.skill.saveFiles";
  const directory = "/fixture/empty-folder";
  const binding = { origin: "https://fixture.invalid", accountId: "42", draftId: "fixture-draft" };
  const expectedReceipt = { directory, fileCount: 3, ...binding, itemId: "skills/fixture", version: "1.0.0" };
  let choice = null;
  const bridge = {
    async chooseDirectory() { assert.fail("the path-only picker cannot be used to save drafts"); },
    async chooseDirectoryTarget(options) { calls.push(["choose", options]); return choice; },
    async invoke(method, value) { calls.push([method, value]); return expectedReceipt; },
  };
  const props = { method, binding, busy: false, run: action => action(), onSaved: receipt => saved.push(receipt) };
  assert.equal(PublicationDownloadButton({ ...props, bridge: { chooseDirectory: bridge.chooseDirectory } }), null);
  assert.equal(PublicationDownloadButton({ ...props, bridge, busy: true }).props.disabled, true);
  const button = PublicationDownloadButton({ ...props, bridge });
  assert.equal(button.props.children, "下载草稿原件");
  const choose = ["choose", { title: "选择保存草稿原件的空目录", createDirectory: true }];
  await button.props.onClick();
  assert.deepEqual(calls, [choose]);
  assert.deepEqual(saved, []);
  choice = { path: directory, ...identity };
  await button.props.onClick();
  assert.deepEqual(calls, [choose, choose, [method, { directory, ...identity, ...binding }]]);
  assert.deepEqual(saved, [expectedReceipt]);
});

test("the receipt details distinguish verified zero files, unconfirmed data, and retained directories", () => {
  const issues = publicationDiskIssues({ directory: "/fixture/chosen", reason: "后续文件的数据状态未确认。",
    retained: [
      { path: "zero", kind: "file", state: "unconfirmed", verifiedZero: true },
      { path: "pending", kind: "file", state: "unconfirmed", truncated: true, verifiedZero: false },
      { path: "dir", kind: "directory", state: "retained" },
    ],
  });
  assert.equal(issues[0].path, "/fixture/chosen");
  assert.match(issues[1].message, /原文件已验零/);
  assert.match(issues[2].message, /长度未确认/);
  assert.equal(issues[3].message, "目录保留。");
  assert.match(publicationDiskIssues({ reason: "NO_RECEIPT", verifiedZero: false, retained: ["response.json"] })[1].message,
    /未确认文件数据状态/);
});

test("the click snapshots the draft binding before awaiting the picker and associates the receipt with the backend identity", async () => {
  const captured = { origin: "https://first.invalid", accountId: "42", draftId: "first-draft" };
  const binding = { ...captured };
  const directory = "/fixture/selected";
  const receipt = { directory, fileCount: 3, origin: captured.origin,
    accountId: captured.accountId, draftId: captured.draftId, itemId: "skills/fixture", version: "1.0.0" };
  const calls = [];
  let selectDirectory, saved;
  const button = PublicationDownloadButton({
    bridge: {
      chooseDirectoryTarget: () => new Promise(resolve => { selectDirectory = resolve; }),
      async invoke(method, input) { calls.push([method, input]); return receipt; },
    },
    method: "market.publish.skill.saveFiles", binding, busy: false,
    run: action => action(), onSaved: value => { saved = value; },
  });
  const clicked = button.props.onClick();
  Object.assign(binding, { origin: "https://second.invalid", accountId: "73", draftId: "second-draft" });
  selectDirectory({ path: directory, ...identity });
  await clicked;
  assert.deepEqual(calls, [["market.publish.skill.saveFiles", { directory, ...identity, ...captured }]]);
  const review = { id: receipt.draftId, item_id: receipt.itemId, version: receipt.version };
  const remote = { origin: receipt.origin, accountId: receipt.accountId, review };
  assert.equal(downloadForReview(saved, remote), receipt);
  assert.equal(downloadForReview(saved, { ...remote, accountId: binding.accountId }), undefined);
  assert.equal(downloadForReview(saved, { ...remote, origin: binding.origin }), undefined);
  assert.equal(downloadForReview(saved, { ...remote, review: { ...review, id: binding.draftId } }), undefined);
});
