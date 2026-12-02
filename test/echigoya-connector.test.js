import test from "node:test";
import assert from "node:assert/strict";

import { serverFunctions } from "./helpers/server-functions.js";

const context = serverFunctions([
  "decodeHtml",
  "cleanText",
  "matchOne",
  "readAttributeFromPattern",
  "normalizeRelativeUrl",
  "splitHtmlBlocks",
  "parseYenPrice",
  "normalizeText",
  "getEchigoyaBrowseCategoryPath",
  "echigoyaListingMatchesTerm",
  "parseEchigoya",
], {
  ECHIGOYA_BASE_URL: "https://www.echigoyamusic.com",
});

test("Echigoya parses active cards and excludes sold-out inventory", () => {
  const html = `
    <ul class="item-list">
      <li>
        <div class="item-icon"></div>
        <div class="item-list-image"><a href="/view/item/000000022065"><img src="https://images.example/moog.jpg" alt=""></a></div>
        <!-- <p class="item-category"><a href="/view/category/ct54">中古新入荷商品</a></p> -->
        <p class="item-name"><a href="/view/item/000000022065">MOOG MINIMOOG VOYAGER 50th Anniversary Edition</a></p>
        <p class="price">660,000円 <span class="list_nuki">(税抜600,000円)</span></p>
      </li>
      <li>
        <div class="item-icon"><p class="item-soldout">SOLD OUT</p></div>
        <div class="item-list-image"><a href="/view/item/000000018934"><img src="https://images.example/muse.jpg" alt=""></a></div>
        <p class="item-name"><a href="/view/item/000000018934">MOOG Muse</a></p>
        <p class="price">629,800円</p>
      </li>
    </ul>
  `;

  const listings = context.parseEchigoya(html);
  assert.equal(listings.length, 1);
  assert.deepEqual({ ...listings[0] }, {
    id: "echigoya-000000022065",
    source: "echigoya",
    region: "japan",
    currency: "JPY",
    title: "MOOG MINIMOOG VOYAGER 50th Anniversary Edition",
    price: 660000,
    condition: "Used",
    shop: "Echigoya Music",
    listedAt: "",
    url: "https://www.echigoyamusic.com/view/item/000000022065",
    image: "https://images.example/moog.jpg",
  });
});

test("Echigoya local title matching removes fuzzy search false positives", () => {
  assert.equal(context.echigoyaListingMatchesTerm({ title: "MOOG MINIMOOG VOYAGER" }, "moog voyager"), true);
  assert.equal(context.echigoyaListingMatchesTerm({ title: "Quasimidi Technox" }, "moog"), false);
  assert.equal(context.echigoyaListingMatchesTerm({ title: "moogie woogie: The Secret of moogie Life" }, "moog"), false);
  assert.equal(context.echigoyaListingMatchesTerm({ title: "Roland JUNO-106" }, "Juno 106"), true);
});

test("Echigoya Gear Scanner browse uses its dedicated used categories", () => {
  assert.equal(context.getEchigoyaBrowseCategoryPath("synthesizers", "シンセサイザー"), "/view/category/ct136");
  assert.equal(context.getEchigoyaBrowseCategoryPath("modular", "ユーロラック"), "/view/category/ct445");
  assert.equal(context.getEchigoyaBrowseCategoryPath("effects-pedals", "ラックエフェクター"), "/view/category/ct45");
  assert.equal(context.getEchigoyaBrowseCategoryPath("all", "リズムマシン"), "/view/category/ct138");
  assert.equal(context.getEchigoyaBrowseCategoryPath("", "Moog"), "");
});
