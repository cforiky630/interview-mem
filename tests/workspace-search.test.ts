import assert from "node:assert/strict";
import { test } from "node:test";
import { searchWorkspace } from "../src/lib/workspace-search";

const data = {
  questions: [
    {
      id: "personal",
      title: "怎么给文档排序？",
      answer: "预备说明。".repeat(300) + "这里通过 BM25 计算相关度。",
      note: "面试前复习",
      tags: ["检索"],
      isOwner: true,
      archived: false,
      folderPath: "知识库 / 排序",
      deckTitle: "排序",
    },
    {
      id: "subscription",
      title: "BM25",
      answer: "交叉排序的基准。",
      note: "",
      tags: [],
      isOwner: false,
      archived: false,
      folderPath: "订阅 / 公开课 / 词项排序",
      deckTitle: "公开课",
    },
  ],
  concepts: [
    {
      id: "concept",
      term: "词项相关性",
      definition: "基于词频和文档频率的排序依据。",
      aliases: ["BM25"],
      folderPath: "文本检索 / 统计模型",
    },
  ],
};

test("workspace search ranks title hits and returns matched excerpts and real paths across both types", () => {
  const results = searchWorkspace(data, " bm25 ", "all");
  assert.equal(results[0].id, "subscription");
  assert.equal(
    results.find((result) => result.id === "personal")?.location,
    "知识库 / 排序",
  );
  assert.match(
    results.find((result) => result.id === "personal")?.snippet ?? "",
    /通过 BM25 计算相关度/,
  );
  assert.ok(
    (results
      .find((result) => result.id === "personal")
      ?.snippet.indexOf("BM25") ?? Infinity) <= 17,
  );
  assert.equal(
    results.find((result) => result.id === "subscription")?.source,
    "订阅",
  );
  assert.equal(
    results.find((result) => result.id === "concept")?.snippet,
    "BM25",
  );
});

test("workspace search filters the corpus and matches terms from separate fields", () => {
  assert.deepEqual(
    searchWorkspace(data, "BM25", "concept").map(({ id }) => id),
    ["concept"],
  );
  assert.deepEqual(
    searchWorkspace(data, "BM25", "question").map(({ id }) => id),
    ["subscription", "personal"],
  );
  assert.deepEqual(
    searchWorkspace(data, "排序 面试前复习", "all").map(({ id }) => id),
    ["personal"],
  );
  assert.deepEqual(searchWorkspace(data, "    ", "all"), []);
});
