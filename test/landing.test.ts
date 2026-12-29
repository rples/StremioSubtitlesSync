import { test } from "node:test";
import assert from "node:assert/strict";
import { landingPage } from "../src/landing";
import { hideConfig } from "../src/log";
import { manifest, TRANSLATED_PATH, translatedManifest } from "../src/manifest";

test("each install page links to its own addon", () => {
  const main = landingPage(manifest, "");
  assert.match(main, /window\.location\.host \+ '\/manifest\.json'/);
  assert.doesNotMatch(main, /ADDON_PATH|\/translated/);

  const translated = landingPage(translatedManifest, TRANSLATED_PATH);
  assert.match(translated, /window\.location\.host \+ '\/translated\/manifest\.json'/);
  assert.match(translated, /window\.location\.origin \+ '\/translated\/'/);
  assert.doesNotMatch(translated, /window\.location\.host \+ '\/(?!translated)/);
});

test("the log never shows the config of an install, for either addon", () => {
  const json = "%7B%22osApiKey%22%3A%22secret%22%7D";
  const base64 = "eyJvc0FwaUtleSI6InNlY3JldCJ9";
  assert.equal(hideConfig(`/${json}/manifest.json`), "/<config>/manifest.json");
  assert.equal(hideConfig(`/translated/${json}/manifest.json`), "/translated/<config>/manifest.json");
  assert.equal(hideConfig(`/translated/{"a":1}/configure`), "/translated/<config>/configure");
  assert.equal(hideConfig(`/${base64}/s/12.sk.pl/movie.srt`), "/<config>/s/12.sk.pl/movie.srt");
  assert.equal(hideConfig("/translated/manifest.json"), "/translated/manifest.json");
  assert.equal(hideConfig("/_/s/12.sk/movie.srt"), "/_/s/12.sk/movie.srt");
});
