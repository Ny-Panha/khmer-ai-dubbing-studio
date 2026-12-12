/**
 * Regression Test: Series Deletion Ghost Prevention (isolated in os.tmpdir)
 *
 * Verifies that:
 * 1. Valid series folders with series.json load cleanly
 * 2. Deleted series folders are permanently removed from disk on deleteSeries()
 * 3. Deleted series return null from getSeriesMetadata()
 * 4. Empty ghost directories (no series.json, no media) are never surfaced
 */
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_UPLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kads-ghost-del-"));
process.env.DRAGONDUB_TEST_UPLOADS_DIR = TEST_UPLOADS_DIR;

const {
  getSeriesMetadata,
  deleteSeries,
} = require("../services/episodeService");

const projectsDir = path.join(TEST_UPLOADS_DIR, "projects");
const TEST_SERIES_ID = `test_ghost_deletion_${Date.now()}`;

describe("Series Deletion Ghost Prevention", () => {
  before(() => {
    const testDir = path.join(projectsDir, TEST_SERIES_ID);
    fs.mkdirSync(path.join(testDir, "episodes", "ep_1"), { recursive: true });
    fs.writeFileSync(
      path.join(testDir, "series.json"),
      JSON.stringify({
        id: TEST_SERIES_ID,
        title: "Test Ghost Series",
        createdAt: Date.now(),
        episodes: [{ id: "ep_1", episodeNumber: 1, title: "EP1" }],
      }),
      "utf8"
    );
  });

  after(() => {
    fs.rmSync(TEST_UPLOADS_DIR, { recursive: true, force: true });
  });

  it("getSeriesMetadata returns valid data for a folder with series.json", () => {
    const meta = getSeriesMetadata(TEST_SERIES_ID);
    assert.ok(meta, "Should return metadata");
    assert.equal(meta.id, TEST_SERIES_ID);
    assert.equal(meta.title, "Test Ghost Series");
  });

  it("deleteSeries removes the folder from disk and returns success", async () => {
    const result = await deleteSeries(TEST_SERIES_ID);
    assert.ok(result.success, `deleteSeries should succeed, got: ${JSON.stringify(result)}`);
    const testDir = path.join(projectsDir, TEST_SERIES_ID);
    assert.ok(!fs.existsSync(testDir), "Folder should be gone from disk after deletion");
  });

  it("getSeriesMetadata returns null for deleted series", () => {
    const meta = getSeriesMetadata(TEST_SERIES_ID);
    assert.equal(meta, null, "Should return null for a deleted series");
  });

  it("ghost directory without series.json and without media returns null", () => {
    const ghostId = `ghost_empty_${Date.now()}`;
    const ghostDir = path.join(projectsDir, ghostId);
    fs.mkdirSync(path.join(ghostDir, "episodes", "ep_1"), { recursive: true });
    try {
      const meta = getSeriesMetadata(ghostId);
      assert.equal(meta, null, "Ghost directory without media should return null");
    } finally {
      fs.rmSync(ghostDir, { recursive: true, force: true });
    }
  });
});
