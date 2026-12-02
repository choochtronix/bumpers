import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { deliverAlertProfile, parseAlertLimit } from "./src/alerts/delivery.js";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { servePublicFile, setSecurityHeaders, publicRequestOrigin } from "./src/http/publicFiles.js";
import { selectRegionSources, groupSourcesByRegion } from "./src/regions/config.js";
import { updateJsonFile, mergeSavedSearchMutation } from "./src/cloud/fileStore.js";
import { BoundedCache, Semaphore, createBoundedFetch, createPublicRouteGuard, createCoalescer, requestContext } from "./src/http/resourceLimits.js";
import "./search-discovery.js";
import "./listing-freshness.js";
import { attachNormalizedListings } from "./src/agents/listingNormalizerAgent.js";
import { agentToolsObject } from "./src/aeo/agentTools.js";
import { runSourceHealthAgent } from "./src/agents/sourceHealthAgent.js";
import { appendSourceHealthLogs, readSourceHealthState } from "./src/lib/sourceHealthStore.js";
import { createBrrtzMcpHandler } from "./src/mcp/brrtzMcpServer.js";
import { getCheckableSources, SOURCE_REGISTRY } from "./src/sources/sourceRegistry.js";
import { createIdleShutdown } from "./src/lib/idleShutdown.js";
import {
  buildGearIndexPlan,
  buildGearIndexRow,
  getGearIndexRegion,
  GEAR_INDEX_REGIONS,
  selectStalestGearIndexPair,
  validateGearIndexCatalog,
} from "./src/gear-index/gearIndexCore.js";
import {
  createBrowseCursor,
  getBrowsePageStart,
  getNextBrowsePageState,
  parseBrowseCursor,
} from "./src/browse/browsePagination.js";
import {
  getJapanBrowseSourceIds,
  getJapanBrowseTerms,
} from "./src/browse/japanBrowsePlan.js";
import { fetchMercariSearchPayload } from "./src/connectors/mercariApi.js";
import {
  classifyMercariConnectorFailure,
  createMercariDiagnostics,
} from "./src/connectors/mercariDiagnostics.js";
import { fetchReverbListingsResponse } from "./src/connectors/reverbApi.js";

const {
  compareListingsBySourceDate,
  normalizeSourceListedAt,
} = globalThis.BrrtzListingFreshness;
const {
  selectSearchDiscoveryTerms,
} = globalThis.BrrtzSearchDiscovery;

const PORT = Number(process.env.PORT || 5173);
const HOST = process.env.HOST || "0.0.0.0";
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PLAYWRIGHT_SYSTEM_CHROME = "/usr/bin/google-chrome-stable";
loadLocalEnvFiles([".env.local", ".env"]);
const DATA_DIR = process.env.BRRTZ_DATA_DIR || join(ROOT, "data");
const CLOUD_DATA_FILE = join(DATA_DIR, "cloud-saved-searches.json");
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const CLOUD_PROVIDER = process.env.BUMPERS_CLOUD_PROVIDER || (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? "supabase" : "file");
const CLOUD_PROFILE_USER_ID = process.env.BUMPERS_CLOUD_USER_ID || "local";
const CLOUD_PROFILE_EMAIL = process.env.BUMPERS_CLOUD_USER_EMAIL || "local-user@brrtz.com";
const CLOUD_PROFILE_NAME = process.env.BUMPERS_CLOUD_USER_NAME || "Local Brrtz User";
const REQUIRE_INVITE = process.env.BUMPERS_REQUIRE_INVITE === "true";
const JOB_TOKEN = process.env.BUMPERS_JOB_TOKEN || "";
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const ALERT_EMAIL_FROM = process.env.BRRTZ_ALERT_EMAIL_FROM || "Brrtz <alerts@brrtz.com>";
const ALERT_DIGEST_BASE_URL = process.env.BRRTZ_ALERT_DIGEST_BASE_URL || "https://brrtz.com";
const ALERT_SEARCH_LIMIT = Number(process.env.BRRTZ_ALERT_SEARCH_LIMIT || 25);
const ALERT_LISTING_LIMIT = Number(process.env.BRRTZ_ALERT_LISTING_LIMIT || 8);
// The catalog lives under src/, not data/: data/ is excluded by .dockerignore
// because it holds generated runtime state, and this file must ship in the image.
const GEAR_INDEX_CATALOG_FILE = join(ROOT, "src", "gear-index", "catalog.json");
const GEAR_INDEX_DATA_FILE = join(DATA_DIR, "gear-index-daily.json");
const GEAR_INDEX_SCHEDULER_ENABLED = process.env.BRRTZ_INDEX_SCHEDULER === "true";
const GEAR_INDEX_INTERVAL_MINUTES = Math.max(5, Number(process.env.BRRTZ_INDEX_INTERVAL_MINUTES) || 45);
// How far back the rotation looks when deciding which pair is stalest. Longer
// than a full cycle (27 pairs x 45 min ~ 20 h) so a pair is never treated as
// unsampled just because the window is too tight.
const GEAR_INDEX_ROTATION_WINDOW_DAYS = 14;
const SOURCE_HEALTH_FILE = join(DATA_DIR, "agent-source-health.json");
const ALERT_EVENTS_FILE = join(DATA_DIR, "saved-search-alert-events.json");
const CURATION_NOISE_INBOX_FILE = join(ROOT, "ops", "curation", "noise-inbox.jsonl");
const DIGIMART_BASE_URL = "https://www.digimart.net";
const DIGIMART_ASSIST_MESSAGE = "Digimart Assist is active. Brrtz is not querying Digimart automatically; open the prepared Digimart search instead.";
const ECHIGOYA_BASE_URL = "https://www.echigoyamusic.com";
const FIVE_G_BASE_URL = "https://fiveg.net";
const IMPLANT4_BASE_URL = "https://shop.implant4.com";
const JIMOTY_BASE_URL = "https://jmty.jp";
const MERCARI_BASE_URL = "https://jp.mercari.com";
const OFFMALL_BASE_URL = "https://netmall.hardoff.co.jp";
const QSIC_BASE_URL = "https://www.qsic.jp";
const RAKUMA_BASE_URL = "https://fril.jp";
const REVERB_API_BASE_URL = "https://api.reverb.com";
const REVERB_BASE_URL = "https://reverb.com";
const REVERB_API_TOKEN = process.env.REVERB_API_TOKEN || "";
let reverbRetryAt = 0;
const EBAY_API_BASE_URL = "https://api.ebay.com";
const EBAY_CLIENT_ID = process.env.EBAY_CLIENT_ID || "";
const EBAY_CLIENT_SECRET = process.env.EBAY_CLIENT_SECRET || "";
const EBAY_MARKETPLACE_ID = process.env.EBAY_MARKETPLACE_ID || "EBAY_US";
const DEFAULT_EBAY_CATEGORY_IDS = ["619"]; // Musical Instruments & Gear
const CONFIGURED_EBAY_CATEGORY_IDS = splitParam(process.env.EBAY_CATEGORY_IDS || "");
const EBAY_CATEGORY_IDS = CONFIGURED_EBAY_CATEGORY_IDS.length
  ? CONFIGURED_EBAY_CATEGORY_IDS
  : DEFAULT_EBAY_CATEGORY_IDS;
const EBAY_PENDING_MESSAGE = "eBay connector is waiting for API approval. Add EBAY_CLIENT_ID and EBAY_CLIENT_SECRET when production keys are available.";
const GUITAR_CENTER_BASE_URL = "https://www.guitarcenter.com";
const GUITAR_CENTER_ASSIST_MESSAGE = "Guitar Center Assist is active. Brrtz is not querying Guitar Center automatically; open the relevant used-gear category instead.";
const GUITAR_CENTER_USED_CATEGORIES = {
  synthesizers: "/Used/Synthesizers-Sound-Modules.gc",
  "drum-machines": "/Used/Drum-Machines-Samplers.gc",
  samplers: "/Used/Drum-Machines-Samplers.gc",
  keyboards: "/Used/Keyboards-MIDI.gc",
};
const SWEETWATER_USED_BASE_URL = "https://www.sweetwater.com/used/listings";
const SWEETWATER_ASSIST_MESSAGE = "Sweetwater Used Assist is active. Brrtz is not querying Sweetwater automatically; open the prepared Sweetwater Used search instead.";
const BAY_AREA_STORE_SOURCE_IDS = ["robotspeak", "mission-synths", "starving-musician", "bananas-at-large", "gelb-music"];
const BAY_AREA_SHOPIFY_SOURCES = {
  robotspeak: {
    baseUrl: "https://robotspeak.com",
    shop: "Robot Speak",
  },
  "mission-synths": {
    baseUrl: "https://www.missionsynths.com",
    shop: "Mission Synths",
  },
  "bananas-at-large": {
    baseUrl: "https://www.bananas.com",
    shop: "Bananas at Large",
  },
};
const STARVING_MUSICIAN_BASE_URL = "https://starvingmusician.com";
const GELB_MUSIC_BASE_URL = "https://gelbmusic.com";
const MAIN_DRAG_BASE_URL = "https://maindragmusic.com";
const ROGUE_MUSIC_BASE_URL = "https://www.roguemusic.com";
const EAST_COAST_STORE_ASSIST_MESSAGE = "East Coast store assist is active. Brrtz is not querying this shop automatically; open the prepared store search instead.";
const EAST_COAST_STORE_ASSIST_SOURCES = {
  "main-drag": {
    baseUrl: "https://maindragmusic.com",
    searchPath: "/search",
    searchParam: "q",
  },
  "rogue-music": {
    baseUrl: "https://www.roguemusic.com",
    fallbackPath: "/",
  },
  "three-wave": {
    baseUrl: "https://threewavemusic.com",
    searchPath: "/search.php",
    searchParam: "search_query",
  },
  "alto-music": {
    baseUrl: "https://www.altomusic.com",
    searchPath: "/search",
    searchParam: "q",
  },
  "tone-tweakers": {
    baseUrl: "https://tonetweakers.com",
    searchPath: "/search",
    searchParam: "q",
  },
  "pro-audio-star": {
    baseUrl: "https://www.proaudiostar.com",
    searchPath: "/catalogsearch/result/",
    searchParam: "q",
  },
};
const CRAIGSLIST_SFBAY_BASE_URL = "https://sfbay.craigslist.org";
const CRAIGSLIST_LA_BASE_URL = "https://losangeles.craigslist.org";
const CRAIGSLIST_EAST_BASE_URL = "https://newyork.craigslist.org";
const CRAIGSLIST_EAST_REGION_TARGETS = [
  { sourceId: "craigslist-east", baseUrl: "https://newyork.craigslist.org", label: "Craigslist NYC" },
  { sourceId: "craigslist-east", baseUrl: "https://newjersey.craigslist.org", label: "Craigslist New Jersey" },
  { sourceId: "craigslist-east", baseUrl: "https://longisland.craigslist.org", label: "Craigslist Long Island" },
  { sourceId: "craigslist-east", baseUrl: "https://hudsonvalley.craigslist.org", label: "Craigslist Hudson Valley" },
  { sourceId: "craigslist-east", baseUrl: "https://boston.craigslist.org", label: "Craigslist Boston" },
  { sourceId: "craigslist-east", baseUrl: "https://philadelphia.craigslist.org", label: "Craigslist Philadelphia" },
  { sourceId: "craigslist-east", baseUrl: "https://washingtondc.craigslist.org", label: "Craigslist DC" },
  { sourceId: "craigslist-east", baseUrl: "https://baltimore.craigslist.org", label: "Craigslist Baltimore" },
];
const JINA_READER_BASE_URL = "https://r.jina.ai/http://";
const YAHOO_AUCTIONS_BASE_URL = "https://auctions.yahoo.co.jp";
const YAHOO_FLEAMARKET_BASE_URL = "https://paypayfleamarket.yahoo.co.jp";
const MERCARI_CACHE_TTL_MS = 5 * 60 * 1000;
const MERCARI_CONNECTOR_TIMEOUT_MS = Math.max(
  5000,
  Number(process.env.BRRTZ_MERCARI_CONNECTOR_TIMEOUT_MS) || 20000,
);
const MERCARI_API_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.BRRTZ_MERCARI_API_TIMEOUT_MS) || 6000,
);
const MERCARI_DIRECT_API_ENABLED = process.env.BRRTZ_MERCARI_DIRECT_API !== "false";
const MERCARI_RESULT_LIMIT = 40;
const MERCARI_TERM_LIMIT = 2;
// The Playwright Chromium the Mercari connector launches stays resident for the
// life of the process, which dominated the Railway memory bill (~1.4 GB held
// continuously). Release it after a quiet spell; the next search relaunches it.
// Set to 0 to keep the browser warm permanently (the old behaviour).
const MERCARI_BROWSER_IDLE_MS = Math.max(0, Number(process.env.BRRTZ_MERCARI_BROWSER_IDLE_MS ?? 10 * 60 * 1000));
const REVERB_RESULT_LIMIT = 32;
const REVERB_TERM_LIMIT = 3;
const REVERB_IPV6_ENABLED = process.env.BRRTZ_REVERB_IPV6 !== "false";
const EBAY_RESULT_LIMIT = 100;
const EBAY_TERM_LIMIT = 3;
const BRAND_BROWSE_TERM_LIMIT = 24;
const US_BROWSE_TERM_LIMIT = 4;
const CRAIGSLIST_DETAIL_VERIFY_LIMIT = 12;
const CRAIGSLIST_DETAIL_VERIFY_CONCURRENCY = 6;
const CRAIGSLIST_MODE = normalizeMode(process.env.BRRTZ_CRAIGSLIST_MODE || process.env.BUMPERS_CRAIGSLIST_MODE || "parked", ["parked", "live"], "parked");
const CRAIGSLIST_PARKED_MESSAGE = "Craigslist Assist is active. Brrtz is not querying Craigslist automatically; open the prepared Craigslist search instead.";
const RAKUMA_THUMBNAIL_BATCH_SIZE = 4;
const RAKUMA_THUMBNAIL_LIMIT = 32;
const RAKUMA_IMAGE_PROXY_CACHE_TTL_MS = 15 * 60 * 1000;
const YAHOO_AUCTIONS_PAGE_SIZE = 100;
const YAHOO_AUCTIONS_DEFAULT_CATEGORY_SWEEPS = [
  "",
  "22436", // Musical instruments
  "2084019003", // Keyboards and synthesizers
];
const DEFAULT_CATEGORY_INTENT = "synthesizers";
const CATEGORY_INTENT_CONFIG = {
  all: {
    label: "All Synth Gear",
    usBrowseTerms: ["synthesizer", "drum machine", "sampler", "sequencer", "eurorack"],
    yahooAuctionsBrowseCategoryIntents: ["synthesizers", "drum-machines"],
    yahooAuctionsCategorySweeps: ["", "22436", "2084019003", "2084019005"],
  },
  synthesizers: {
    label: "Synthesizers",
    usBrowseTerms: ["synthesizer", "analog synth", "vintage synth"],
    yahooAuctionsBrowseCategoryId: "2084019003",
    yahooAuctionsCategorySweeps: YAHOO_AUCTIONS_DEFAULT_CATEGORY_SWEEPS,
  },
  "drum-machines": {
    label: "Drum Machines",
    usBrowseTerms: ["drum machine", "rhythm machine", "analog drum machine"],
    yahooAuctionsBrowseCategoryId: "2084019005",
    yahooAuctionsCategorySweeps: ["", "22436", "2084019005"],
  },
  samplers: {
    label: "Samplers",
    usBrowseTerms: ["sampler", "akai mpc", "sp-404"],
    yahooAuctionsBrowseTerms: ["sampler", "サンプラー", "akai mpc", "sp-404"],
    yahooAuctionsCategorySweeps: ["", "22436"],
  },
  sequencers: {
    label: "Sequencers",
    usBrowseTerms: ["sequencer", "step sequencer", "midi sequencer"],
    yahooAuctionsBrowseTerms: ["sequencer", "シーケンサー", "step sequencer"],
    yahooAuctionsCategorySweeps: ["", "22436"],
  },
  modular: {
    label: "Eurorack / Modular",
    usBrowseTerms: ["eurorack", "modular synth", "synth module"],
    yahooAuctionsBrowseTerms: ["eurorack", "modular synth", "モジュラーシンセ", "ユーロラック"],
    yahooAuctionsCategorySweeps: ["", "22436"],
  },
  "effects-pedals": {
    label: "Effects",
    usBrowseTerms: ["effects processor", "rack effects", "multi effects processor", "delay unit", "reverb unit"],
    yahooAuctionsBrowseTerms: ["effects processor", "rack effects", "multi effects", "delay unit", "reverb unit", "ラックエフェクター", "マルチエフェクター", "ディレイ", "リバーブ"],
    yahooAuctionsCategorySweeps: ["", "22436"],
  },
  "pro-audio": {
    label: "Pro Audio",
    usBrowseTerms: ["audio interface", "mixer", "compressor", "preamp"],
    yahooAuctionsBrowseCategoryId: "2084019010",
    yahooAuctionsBrowseTerms: ["audio interface", "mixer", "compressor", "preamp", "オーディオインターフェイス", "ミキサー"],
    yahooAuctionsCategorySweeps: ["", "22436", "2084019010"],
  },
};
const YAHOO_AUCTIONS_RHYTHM_CATEGORY = "2084019005";
const YAHOO_AUCTIONS_RHYTHM_TERMS = [
  "drum machine",
  "drum machines",
  "rhythm machine",
  "ドラムマシン",
  "リズムマシン",
  "リズムボックス",
];
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Brrtz/0.1 local personal gear search";
const CRAIGSLIST_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const fetch = createBoundedFetch();
const publicRouteGuard = createPublicRouteGuard();
const coalesceConnector = createCoalescer();
const sourceRuntimeHealth = new Map();
let lastAlertJob = null;
const mercariSlots = new Semaphore(2, 16);
const mercariCache = new BoundedCache({ maxEntries: 100 });
const mercariDiagnostics = createMercariDiagnostics({ directApiEnabled: MERCARI_DIRECT_API_ENABLED });
const rakumaThumbnailCache = new BoundedCache({ maxEntries: 500 });
const rakumaImageProxyCache = new BoundedCache({ maxEntries: 200, maxBytes: 32 * 1024 * 1024 });
let ebayTokenCache = null;
let mercariBrowserPromise;
const mercariBrowserIdle = createIdleShutdown({
  idleMs: MERCARI_BROWSER_IDLE_MS,
  onIdle: () => {
    void closeMercariBrowser()
      .then(() => console.log("Mercari browser released after idle timeout."))
      .catch((error) => console.warn(`Mercari browser idle shutdown failed: ${error instanceof Error ? error.message : error}`));
  },
});

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
};

const ROBOTS_TXT_LINES = [
  "User-agent: *",
  "Allow: /",
  "",
  "Disallow: /api/",
  "Disallow: /data/",
  "Disallow: /.env",
  "Disallow: /.env.local",
  "",
  "Sitemap: https://brrtz.com/sitemap.xml",
];

const LLMS_TXT_LINES = [
  "# Brrtz",
  "",
  "> Brrtz is a free beta gear radar for finding used synthesizers, drum machines, samplers, modular, effects, and pro audio across regional marketplaces — with particular strength in Japanese sources like Yahoo Auctions and Mercari — always linking buyers back to the original listing.",
  "",
  "Brrtz helps musicians search multiple used-gear sources from one interface. It normalizes listing summaries with source, region, currency, title, price, URL, image context, and freshness signals, then links users back to the original listing source.",
  "",
  "## Boundaries and Safety",
  "",
  "- Brrtz is not a merchant, reseller, or marketplace.",
  "- Brrtz does not own source listings.",
  "- Brrtz should not be treated as a full listing database.",
  "- Do not crawl `/api/` or `/data/`.",
  "- Prefer linking users to Brrtz search URLs, model pages, region pages, source pages, or original source URLs.",
  "- Saved searches, watched items, alerts, and profile preferences require explicit user authorization.",
  "",
  "## Public URLs",
  "",
  "- [Home and app](https://brrtz.com/): Main Brrtz search app.",
  "- [About Brrtz](https://brrtz.com/about): Human-readable product context.",
  "- [Regions](https://brrtz.com/regions): Supported region groups.",
  "- [Sources](https://brrtz.com/sources): Source coverage and source posture.",
  "- [For agents](https://brrtz.com/for-agents): Agent-readable Brrtz guide.",
  "- [Gear model pages](https://brrtz.com/gear): Durable model-intent pages.",
  "- [Moog Minimoog](https://brrtz.com/gear/moog-minimoog): Model-intent page.",
  "- [ARP 2600](https://brrtz.com/gear/arp-2600): Model-intent page.",
  "- [Roland TR-808](https://brrtz.com/gear/roland-tr-808): Model-intent page.",
  "- [Roland Juno-106](https://brrtz.com/gear/roland-juno-106): Model-intent page.",
  "- [Roland TB-303](https://brrtz.com/gear/roland-tb-303): Model-intent page.",
  "- [Roland SH-101](https://brrtz.com/gear/roland-sh-101): Model-intent page.",
  "- [Roland Jupiter-8](https://brrtz.com/gear/roland-jupiter-8): Model-intent page.",
  "- [Sequential Prophet-5](https://brrtz.com/gear/sequential-prophet-5): Model-intent page.",
  "- [Yamaha DX7](https://brrtz.com/gear/yamaha-dx7): Model-intent page.",
  "- [Korg MS-20](https://brrtz.com/gear/korg-ms-20): Model-intent page.",
  "- [Akai MPC3000](https://brrtz.com/gear/akai-mpc3000): Model-intent page.",
  "- [E-mu SP-1200](https://brrtz.com/gear/e-mu-sp-1200): Model-intent page.",
  "- [Roland SP-404](https://brrtz.com/gear/roland-sp-404): Model-intent page.",
  "- [Roland TR-909](https://brrtz.com/gear/roland-tr-909): Model-intent page.",
  "- [Roland Juno-60](https://brrtz.com/gear/roland-juno-60): Model-intent page.",
  "- [Korg Minilogue](https://brrtz.com/gear/korg-minilogue): Model-intent page.",
  "- [Moog Voyager](https://brrtz.com/gear/moog-voyager): Model-intent page.",
  "- [Elektron Digitakt](https://brrtz.com/gear/elektron-digitakt): Model-intent page.",
  "- [Akai MPC2000XL](https://brrtz.com/gear/akai-mpc2000xl): Model-intent page.",
  "- [Agent connector spec](https://brrtz.com/agent-connector): Draft connector spec.",
  "- [Agent tools JSON](https://brrtz.com/agent-tools.json): Machine-readable live and planned tools.",
  "",
  "## Supported Region IDs",
  "",
  "- `japan`",
  "- `bay-area`",
  "- `los-angeles`",
  "- `east-coast`",
  "- `uk`",
  "",
  "## Supported Category IDs",
  "",
  "- `all`",
  "- `synthesizers`",
  "- `drum-machines`",
  "- `samplers`",
  "- `modular`",
  "- `effects-pedals`",
  "- `pro-audio`",
  "",
  "## Search URL Pattern",
  "",
  "Agents may open Brrtz searches with query, region, and category parameters.",
  "",
  "Use region-first ordering:",
  "",
  "`https://brrtz.com/search?region=bay-area&category=synthesizers&q=moog%20voyager`",
  "",
  "Parameterized form:",
  "",
  "`https://brrtz.com/search?region={region}&category={category}&q={query}`",
  "",
  "Arbitrary `/search` URLs are accessible to users and agents, but traditional search engines may receive `noindex,follow` to avoid infinite crawl space.",
  "",
  "## MCP Connector",
  "",
  "Brrtz exposes a public read-only Model Context Protocol endpoint at `https://brrtz.com/mcp`.",
  "",
  "Live beta tools:",
  "",
  "- `search_gear`",
  "- `get_regions`",
  "- `get_sources`",
  "",
  "Planned user-authorized tools:",
  "- `save_search`",
  "- `watch_listing`",
  "- `get_new_matches`",
  "",
  "See [the connector spec](https://brrtz.com/agent-connector) and [machine-readable tool manifest](https://brrtz.com/agent-tools.json).",
];

const handleBrrtzMcpRequest = createBrrtzMcpHandler({
  searchGear: searchMcpGear,
});

createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, async (request, response) => {
  setSecurityHeaders(request, response);
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host}`);
    if (!publicRouteGuard(request, response, url)) return;

    if (url.pathname === "/robots.txt") {
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(`${ROBOTS_TXT_LINES.join("\n")}\n`);
      return;
    }

    if (url.pathname === "/llms.txt") {
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(`${LLMS_TXT_LINES.join("\n")}\n`);
      return;
    }

    if (url.pathname === "/agent-tools.json") {
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(`${JSON.stringify(agentToolsObject, null, 2)}\n`);
      return;
    }

    if (url.pathname === "/mcp") {
      await handleBrrtzMcpRequest(request, response);
      return;
    }

    if (url.pathname === "/api/health") {
      handleHealthCheck(request, response);
      return;
    }

    if (url.pathname === "/api/search") {
      await runPublicSearch(request, response, () => handleSearch(url, response));
      return;
    }

    if (url.pathname === "/api/browse") {
      await runPublicSearch(request, response, () => handleBrowse(url, response));
      return;
    }

    if (url.pathname === "/api/auth/config") {
      handleAuthConfig(request, response);
      return;
    }

    if (url.pathname === "/api/cloud/saved-searches") {
      await handleCloudSavedSearches(request, response);
      return;
    }

    if (url.pathname === "/api/cloud/profile") {
      await handleCloudProfile(request, response);
      return;
    }

    if (url.pathname === "/api/admin/sources") {
      await handleAdminSources(request, response);
      return;
    }

    if (url.pathname === "/api/admin/sources/health") {
      await handleAdminSourceHealth(request, response);
      return;
    }

    if (url.pathname === "/api/curation/noise") {
      await handleCurationNoise(request, response);
      return;
    }

    if (url.pathname === "/api/jobs/source-health") {
      await handleSourceHealthJob(request, url, response);
      return;
    }

    if (url.pathname === "/api/jobs/saved-search-alerts") {
      await handleSavedSearchAlertsJob(request, url, response);
      return;
    }

    if (url.pathname === "/api/jobs/gear-index") {
      await handleGearIndexJob(request, url, response);
      return;
    }

    if (url.pathname === "/api/gear-index") {
      await handleGearIndexRead(url, response);
      return;
    }

    if (url.pathname === "/api/rakuma-image") {
      await handleRakumaImageProxy(url, response);
      return;
    }

    if (url.pathname === "/api/rakuma-thumbnail") {
      await handleRakumaThumbnail(url, response);
      return;
    }

    if (url.pathname === "/search") {
      await serveSearchPage(request, url, response);
      return;
    }

    await serveStatic(request, url.pathname, response);
  } catch (error) {
    if (response.destroyed || response.writableEnded) return;
    if (error.code === "capacity") {
      response.setHeader("Retry-After", "5");
      sendJson(response, 503, { error: "busy", message: "Brrtz is busy. Please try again shortly." });
      return;
    }
    if (error.code === "migration_required") {
      sendJson(response, 424, { error: error.code, message: "Cloud sync is awaiting the saved-search integrity migration. Your local changes are preserved." });
      return;
    }
    sendJson(response, 500, {
      error: "server_error",
      message: "The request could not be completed. Please try again.",
    });
  }
}).listen(PORT, HOST, () => {
  console.log(`Brrtz running locally at http://127.0.0.1:${PORT}`);
  for (const url of getLanUrls(PORT)) {
    console.log(`Brrtz available on your Wi-Fi at ${url}`);
  }
  startGearIndexScheduler();
});

function getLanUrls(port) {
  return Object.values(networkInterfaces())
    .flat()
    .filter((details) => details && details.family === "IPv4" && !details.internal)
    .map((details) => `http://${details.address}:${port}`);
}

const publicSearchSlots = new Semaphore(20, 32);
async function runPublicSearch(request, response, callback) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  const onClose = () => { if (!response.writableEnded) controller.abort(); };
  response.on("close", onClose);
  let release;
  try {
    release = await publicSearchSlots.acquire(signal);
    await requestContext.run({ signal }, callback);
  } finally { release?.(); response.off("close", onClose); }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await closeMercariBrowser();
    process.exit(0);
  });
}

function loadLocalEnvFiles(fileNames) {
  for (const fileName of fileNames) {
    const filePath = join(ROOT, fileName);
    if (!existsSync(filePath)) continue;

    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const separatorIndex = trimmed.indexOf("=");
      if (separatorIndex === -1) continue;

      const key = trimmed.slice(0, separatorIndex).trim();
      const rawValue = trimmed.slice(separatorIndex + 1).trim();
      if (!key || process.env[key] !== undefined) continue;

      process.env[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  }
}

function handleAuthConfig(request, response) {
  if (request.method !== "GET") {
    response.writeHead(405, {
      "allow": "GET",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  sendJson(response, 200, {
    provider: "supabase",
    enabled: Boolean(SUPABASE_URL && SUPABASE_ANON_KEY),
    supabaseUrl: SUPABASE_URL,
    anonKey: SUPABASE_ANON_KEY,
    redirectTo: getRequestOrigin(request),
  });
}

function handleHealthCheck(request, response) {
  if (request.method !== "GET") {
    response.writeHead(405, {
      "allow": "GET",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  sendJson(response, 200, {
    ok: true,
    app: "brrtz",
    cloudProvider: CLOUD_PROVIDER,
    inviteRequired: REQUIRE_INVITE,
    supabaseConfigured: Boolean(SUPABASE_URL && SUPABASE_ANON_KEY && SUPABASE_SERVICE_ROLE_KEY),
    ebayConfigured: hasEbayCredentials(),
    craigslistMode: CRAIGSLIST_MODE,
    liveness: "ok",
    revision: String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.BRRTZ_REVISION || "local").slice(0, 40),
    uptimeSeconds: Math.floor(process.uptime()),
    sources: Object.fromEntries(sourceRuntimeHealth),
    alerts: lastAlertJob,
    checkedAt: new Date().toISOString(),
  });
}

function getRequestOrigin(request) {
  return publicRequestOrigin(request);
}

async function handleCloudSavedSearches(request, response) {
  let cloudUser;
  try {
    cloudUser = await getRequestCloudUser(request);
  } catch (error) {
    if (error instanceof AuthVerificationError) {
      sendJson(response, 401, {
        error: "auth_verification_failed",
        message: error.message,
      });
      return;
    }

    throw error;
  }

  if (request.method === "GET") {
    sendJson(response, 200, await readCloudSavedSearches(cloudUser));
    return;
  }

  if (request.method === "PUT") {
    const payload = await readJsonBody(request);
    if (payload.syncProtocol !== 1 || !Number.isInteger(payload.revision) || payload.revision < 0) {
      sendJson(response, 409, { error: "sync_upgrade_required", message: "Reload Brrtz and sync before saving." });
      return;
    }
    if (!Array.isArray(payload.profiles) || payload.profiles.length > 500 || !Array.isArray(payload.deletedIds)
      || payload.deletedIds.length > 5000 || payload.profiles.some((p) => !p || typeof p.id !== "string" || !p.id || !Array.isArray(p.terms))) {
      sendJson(response, 400, { error: "invalid_saved_search_batch" });
      return;
    }
    const nextCloudState = createCloudSavedSearchState(payload, cloudUser);
    const savedCloudState = await writeCloudSavedSearches(nextCloudState, cloudUser);
    if (savedCloudState.conflict) {
      sendJson(response, 409, { error: "sync_conflict", message: "Your account changed on another device. Sync again to merge the latest changes." });
      return;
    }
    sendJson(response, 200, savedCloudState);
    return;
  }

  response.writeHead(405, {
    "allow": "GET, PUT",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ error: "method_not_allowed" }));
}

async function handleCloudProfile(request, response) {
  let cloudUser;
  try {
    cloudUser = await getRequestCloudUser(request);
  } catch (error) {
    if (error instanceof AuthVerificationError) {
      sendJson(response, 401, {
        error: "auth_verification_failed",
        message: error.message,
      });
      return;
    }

    throw error;
  }

  if (request.method === "GET") {
    try {
      sendJson(response, 200, await readCloudProfile(cloudUser));
    } catch (error) {
      sendCloudSetupError(response, error);
    }
    return;
  }

  if (request.method === "PUT") {
    try {
      const payload = await readJsonBody(request);
      sendJson(response, 200, await writeCloudProfile(cloudUser, payload));
    } catch (error) {
      sendCloudSetupError(response, error);
    }
    return;
  }

  response.writeHead(405, {
    "allow": "GET, PUT",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ error: "method_not_allowed" }));
}

async function handleAdminSources(request, response) {
  if (!isAuthorizedOpsRequest(request)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }

  sendJson(response, 200, {
    sources: SOURCE_REGISTRY,
    count: SOURCE_REGISTRY.length,
  });
}

async function handleAdminSourceHealth(request, response) {
  if (!isAuthorizedOpsRequest(request)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }

  sendJson(response, 200, await readSourceHealthState(SOURCE_HEALTH_FILE));
}

async function handleCurationNoise(request, response) {
  if (request.method !== "POST") {
    response.writeHead(405, {
      "allow": "POST",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] || "")) {
    sendJson(response, 415, { error: "json_required" }); return;
  }
  const payload = await readJsonBody(request, {
    maxBytes: 128_000,
    tooLargeMessage: "Curation feedback payload is too large.",
  });
  const record = createCurationNoiseRecord(payload);

  if (!record.listing.title && !record.listing.url) {
    sendJson(response, 400, {
      error: "invalid_noise_feedback",
      message: "Noise feedback needs at least a listing title or URL.",
    });
    return;
  }

  await appendCurationNoiseRecord(record);
  sendJson(response, 201, {
    ok: true,
    capturedAt: record.capturedAt,
    dedupeKey: record.dedupeKey,
  });
}

async function handleSourceHealthJob(request, url, response) {
  if (!isAuthorizedOpsRequest(request)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }

  const regionId = url.searchParams.get("region") || "japan";
  const sourceIds = splitParam(url.searchParams.get("sources"));
  const checkableSources = getHealthSourcesForRegion(regionId)
    .filter((source) => sourceIds.length === 0 || sourceIds.includes(source.id))
    .filter((source) => Boolean(getSourceHealthSearchFn(source.id)));

  const result = await runSourceHealthAgent({
    sources: checkableSources,
    checkSource: checkSourceHealthSource,
  });
  const state = await appendSourceHealthLogs(SOURCE_HEALTH_FILE, result.logs);

  sendJson(response, 200, {
    ...result,
    persisted: true,
    sourceCount: checkableSources.length,
    latestState: state.sources,
  });
}

async function handleSavedSearchAlertsJob(request, url, response) {
  if (!isAuthorizedOpsRequest(request)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }

  if (!["GET", "POST"].includes(request.method)) {
    response.writeHead(405, {
      "allow": "GET, POST",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  const dryRun = url.searchParams.get("dryRun") === "true" || url.searchParams.get("dry_run") === "true";
  let limit;
  try { limit = parseAlertLimit(url.searchParams.get("limit"), ALERT_SEARCH_LIMIT); }
  catch { sendJson(response, 400, { error: "invalid_alert_limit" }); return; }
  const result = await runSavedSearchAlertDigest({ dryRun, limit });
  lastAlertJob = { checkedAt: result.checkedAt, ok: result.ok, dryRun: result.dryRun, processed: result.processedSearchCount, sent: result.emailedSearchCount };
  sendJson(response, 200, result);
}

async function runSavedSearchAlertDigest(options = {}) {
  const startedAt = Date.now();
  const dryRun = Boolean(options.dryRun);
  const limit = parseAlertLimit(options.limit, ALERT_SEARCH_LIMIT);
  // File mode remains a development dry-run, never an uncoordinated mail sender.
  const candidates = isSupabaseCloudEnabled()
    ? await supabaseRequest("/rest/v1/rpc/brrtz_due_alert_searches", { method: "POST", body: JSON.stringify({ p_limit: limit }) })
    : (await readAlertEnabledSavedSearchProfiles()).slice(0, limit).map((profile) => ({ profile, state: {} }));
  const reports = [];
  for (const candidate of candidates) {
    const profile = isSupabaseCloudEnabled() ? rowToSavedSearchProfile(candidate.profile) : candidate.profile;
    const searchId = getSavedSearchAlertSearchId(profile);
    const token = randomUUID();
    let state = candidate.state;
    try {
      if (!dryRun && !isSupabaseCloudEnabled()) throw new Error("Live alerts require transactional cloud storage.");
      if (!dryRun) {
        state = await supabaseRequest("/rest/v1/rpc/brrtz_claim_alert_search", {
          method: "POST", body: JSON.stringify({ p_id: searchId, p_token: token }),
        });
        if (!state) continue;
      }
      const report = await deliverAlertProfile(profile, state, {
        search: fetchSavedSearchAlertResults,
        events: readSavedSearchAlertEvents,
        event: (p, listing, notifiedAt) => createSavedSearchAlertEvent({ userId: p.userId, searchId, listing, notifiedAt }),
        recipient: getAlertRecipientForUser,
        emailConfigured: isAlertEmailConfigured,
        appendEvents: appendSavedSearchAlertEvents,
        send: sendSavedSearchAlertEmail,
        save: async (nextState, release) => {
          await supabaseRequest("/rest/v1/rpc/brrtz_save_alert_state", {
            method: "POST", body: JSON.stringify({ p_id: searchId, p_token: token, p_state: nextState, p_release: release }),
          });
          state = nextState;
        },
      }, { dryRun, listingLimit: getPositiveInteger(ALERT_LISTING_LIMIT, 8) });
      reports.push({ searchId, ...report, state: undefined });
    } catch (error) {
      reports.push({ searchId, newCount: 0, emailSent: false, error: error.message === "delivery_review_required" ? error.message : "alert_processing_failed" });
      if (!dryRun && state && isSupabaseCloudEnabled()) {
        await supabaseRequest("/rest/v1/rpc/brrtz_save_alert_state", {
          method: "POST", body: JSON.stringify({ p_id: searchId, p_token: token,
            p_state: { ...state, nextDueAt: new Date(Date.now() + 300_000).toISOString() }, p_release: true }),
        }).catch(() => {});
      }
    }
  }
  return { ok: reports.every((report) => !report.error), dryRun, emailConfigured: isAlertEmailConfigured(),
    storage: isSupabaseCloudEnabled() ? "supabase" : "file", checkedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt, eligibleSearchCount: candidates.length, processedSearchCount: reports.length,
    newListingCount: reports.reduce((sum, report) => sum + report.newCount, 0),
    emailedSearchCount: reports.filter((report) => report.emailSent).length, reports };
}


async function fetchSavedSearchAlertResults(profile) {
  const params = new URLSearchParams({
    terms: normalizeArrayField(profile.terms).join("|"),
    excludes: normalizeArrayField(profile.excludes).join("|"),
    categoryIntent: String(profile.categoryIntent || "synthesizers"),
    maxPrice: String(Number(profile.maxPrice || 0)),
    sources: normalizeArrayField(profile.sources).join("|"),
    region: String(profile.regionId || "japan"),
  });
  const response = await fetch(`http://127.0.0.1:${PORT}/api/search?${params.toString()}`, {
    cache: "no-store",
    timeoutMs: 65_000,
  });

  if (!response.ok) {
    throw new Error(`Alert search for ${profile.name || "saved search"} failed with ${response.status}.`);
  }

  return response.json();
}

async function readAlertEnabledSavedSearchProfiles() {
  if (isSupabaseCloudEnabled()) {
    const rows = await supabaseRequest("/rest/v1/saved_searches?alerts_enabled=eq.true&deleted_at=is.null&order=updated_at.desc");
    return Array.isArray(rows) ? rows.map(rowToSavedSearchProfile) : [];
  }

  const state = await readCloudSavedSearches();
  return (Array.isArray(state.profiles) ? state.profiles : [])
    .map(rowToSavedSearchProfileSafe)
    .filter((profile) => profile.alertsEnabled && !profile.deletedAt);
}

function rowToSavedSearchProfileSafe(profile) {
  return {
    ...profile,
    userId: profile.userId || profile.user?.id || CLOUD_PROFILE_USER_ID,
    alertMode: ["immediate", "hourly", "daily"].includes(profile.alertMode) ? profile.alertMode : "daily",
    alertsEnabled: Boolean(profile.alertsEnabled),
    terms: normalizeArrayField(profile.terms),
    excludes: normalizeArrayField(profile.excludes),
    noiseTerms: normalizeArrayField(profile.noiseTerms),
    sources: normalizeArrayField(profile.sources),
    regionId: profile.regionId || "japan",
    maxPrice: Number(profile.maxPrice || 0),
  };
}

async function getAlertRecipientForUser(userId) {
  if (isSupabaseCloudEnabled()) {
    const rows = await supabaseRequest(`/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}&select=email,name&limit=1`);
    const row = Array.isArray(rows) ? rows[0] : null;
    return {
      email: normalizeEmail(row?.email),
      name: row?.name || "",
    };
  }

  const state = await readCloudSavedSearches();
  return {
    email: normalizeEmail(state.user?.email || CLOUD_PROFILE_EMAIL),
    name: state.user?.name || CLOUD_PROFILE_NAME,
  };
}

async function readSavedSearchAlertEvents(profile = null) {
  if (isSupabaseCloudEnabled()) {
    const scope = profile ? `&user_id=eq.${encodeURIComponent(profile.userId)}&saved_search_id=eq.${encodeURIComponent(getSavedSearchAlertSearchId(profile))}` : "";
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await supabaseRequest(`/rest/v1/saved_search_alert_events?select=id,user_id,saved_search_id,listing_id,notified_at&order=id&limit=1000&offset=${offset}${scope}`);
      rows.push(...page);
      if (page.length < 1000) break;
    }
    return Array.isArray(rows) ? rows.map((row) => ({
      eventKey: row.id,
      userId: row.user_id,
      searchId: row.saved_search_id,
      listingId: row.listing_id,
      notifiedAt: row.notified_at,
    })) : [];
  }

  try {
    const payload = JSON.parse(await readFile(ALERT_EVENTS_FILE, "utf8"));
    return Array.isArray(payload.events) ? payload.events : [];
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return [];
  }
}

async function appendSavedSearchAlertEvents(events) {
  if (events.length === 0) return;

  if (isSupabaseCloudEnabled()) {
    await supabaseRequest("/rest/v1/saved_search_alert_events?on_conflict=id", {
      method: "POST",
      headers: {
        prefer: "resolution=ignore-duplicates,return=minimal",
      },
      body: JSON.stringify(events.map(savedSearchAlertEventToRow)),
    });
    return;
  }

  const currentEvents = await readSavedSearchAlertEvents();
  const seen = new Set(currentEvents.map((event) => event.eventKey));
  const nextEvents = [
    ...currentEvents,
    ...events.filter((event) => {
      if (seen.has(event.eventKey)) return false;
      seen.add(event.eventKey);
      return true;
    }),
  ];
  await mkdir(join(ROOT, "data"), { recursive: true });
  await writeFile(ALERT_EVENTS_FILE, `${JSON.stringify({ events: nextEvents }, null, 2)}\n`, "utf8");
}

function createSavedSearchAlertEvent({ userId, searchId, listing, notifiedAt }) {
  const eventKey = createSavedSearchAlertEventKey(userId, searchId, listing);
  if (!eventKey) return null;
  return {
    eventKey,
    userId,
    searchId,
    listingId: getListingAlertId(listing),
    source: String(listing.source || ""),
    title: String(listing.title || ""),
    url: String(listing.url || ""),
    price: Number(listing.price || 0),
    currency: String(listing.currency || ""),
    firstSeenAt: new Date().toISOString(),
    notifiedAt,
  };
}

function savedSearchAlertEventToRow(event) {
  return {
    id: event.eventKey,
    user_id: event.userId,
    saved_search_id: event.searchId,
    listing_id: event.listingId,
    source: event.source,
    title: event.title,
    url: event.url,
    price: event.price,
    currency: event.currency,
    first_seen_at: event.firstSeenAt,
    notified_at: event.notifiedAt,
  };
}

function createSavedSearchAlertEventKey(userId, searchId, listing) {
  const listingId = getListingAlertId(listing);
  if (!listingId) return "";
  return [userId, searchId, listingId].map((part) => String(part || "").replace(/\s+/g, "_")).join(":").slice(0, 420);
}

function getSavedSearchAlertSearchId(profile) {
  return String(profile.sync?.remoteId || profile.id || createServerSearchId(profile.name));
}

function getListingAlertId(listing) {
  return String(listing?.id || listing?.url || "").trim();
}

function isAlertEmailConfigured() {
  return Boolean(RESEND_API_KEY && ALERT_EMAIL_FROM);
}

async function sendSavedSearchAlertEmail({ profile, recipient, listings, totalNewCount, idempotencyKey }) {
  const subject = `Brrtz found ${totalNewCount} new ${totalNewCount === 1 ? "listing" : "listings"} for ${profile.name}`;
  const searchUrl = createSavedSearchAlertUrl(profile);
  const text = createSavedSearchAlertEmailText({ profile, listings, totalNewCount, searchUrl });
  const html = createSavedSearchAlertEmailHtml({ profile, listings, totalNewCount, searchUrl });
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${RESEND_API_KEY}`,
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: ALERT_EMAIL_FROM,
      to: [recipient.email],
      subject,
      text,
      html,
    }),
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Resend alert email failed with ${response.status}: ${message || response.statusText}`);
  }
}

function createSavedSearchAlertUrl(profile) {
  const url = new URL("/search", ALERT_DIGEST_BASE_URL);
  url.searchParams.set("region", profile.regionId || "japan");
  url.searchParams.set("q", normalizeArrayField(profile.terms).join("\n"));
  url.searchParams.set("category", profile.categoryIntent || "synthesizers");
  return url.toString();
}

function createSavedSearchAlertEmailText({ profile, listings, totalNewCount, searchUrl }) {
  const lines = [
    `Brrtz found ${totalNewCount} new ${totalNewCount === 1 ? "listing" : "listings"} for ${profile.name}.`,
    "",
    ...listings.map((listing, index) => [
      `${index + 1}. ${listing.title || "Untitled listing"}`,
      `${formatAlertPrice(listing)} · ${listing.source || "source"}`,
      listing.url || "",
    ].join("\n")),
    "",
    `View results: ${searchUrl}`,
    "Manage alerts from your Brrtz saved searches page.",
  ];
  return lines.join("\n\n");
}

function createSavedSearchAlertEmailHtml({ profile, listings, totalNewCount, searchUrl }) {
  const listingItems = listings.map((listing) => `
    <li style="margin:0 0 16px;">
      <strong>${escapeHtml(listing.title || "Untitled listing")}</strong><br>
      <span>${escapeHtml(formatAlertPrice(listing))} · ${escapeHtml(listing.source || "source")}</span><br>
      ${listing.url ? `<a href="${escapeHtml(listing.url)}">Open original listing</a>` : ""}
    </li>
  `).join("");

  return `
    <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.45;color:#101820;">
      <h1 style="font-size:24px;margin:0 0 12px;">Brrtz found ${totalNewCount} new ${totalNewCount === 1 ? "listing" : "listings"} for ${escapeHtml(profile.name || "your saved search")}</h1>
      <ol style="padding-left:20px;margin:0 0 20px;">${listingItems}</ol>
      <p><a href="${escapeHtml(searchUrl)}" style="font-weight:700;">View results on Brrtz</a></p>
      <p style="color:#667;font-size:13px;">Manage alerts from your Brrtz saved searches page.</p>
    </div>
  `;
}

function formatAlertPrice(listing) {
  const price = Number(listing.price || 0);
  if (!Number.isFinite(price) || price <= 0) return "Price unavailable";
  const currency = listing.currency === "USD" ? "USD" : "JPY";
  return new Intl.NumberFormat(currency === "USD" ? "en-US" : "ja-JP", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(price);
}

function maskEmail(email) {
  const [name, domain] = String(email || "").split("@");
  if (!name || !domain) return "";
  return `${name.slice(0, 2)}***@${domain}`;
}

function getPositiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

const SHARED_SOURCE_HEALTH_REGION_IDS = {
  "bay-area": ["craigslist-sfbay", "reverb-us", "ebay-us", ...BAY_AREA_STORE_SOURCE_IDS],
  "los-angeles": ["craigslist-la", "reverb-us", "ebay-us"],
  "east-coast": ["craigslist-east", "reverb-us", "ebay-us"],
  uk: ["reverb-uk", "ebay-uk"],
};

function getHealthSourcesForRegion(regionId) {
  const checkableSources = getCheckableSources();
  const sharedSourceIds = SHARED_SOURCE_HEALTH_REGION_IDS[regionId];

  if (!sharedSourceIds) {
    return checkableSources.filter((source) => source.regionId === regionId);
  }

  const allowedSourceIds = new Set(sharedSourceIds);
  return checkableSources.filter((source) => allowedSourceIds.has(source.id));
}

async function checkSourceHealthSource(source) {
  const searchFn = getSourceHealthSearchFn(source.id);
  if (!searchFn) {
    return {
      listingsFound: 0,
      errorMessage: `No health adapter wired for ${source.id}`,
    };
  }

  const term = source.testQuery || "synth";
  const listings = await searchFn(term);
  return { listingsFound: Array.isArray(listings) ? listings.length : 0 };
}

function getSourceHealthSearchFn(sourceId) {
  if (!isCraigslistLiveEnabled() && sourceId.startsWith("craigslist-")) return null;
  if (["ebay-us", "ebay-uk"].includes(sourceId) && !hasEbayCredentials()) return null;

  return {
    "ebay-us": searchEbayUs,
    "ebay-uk": searchEbayUk,
    echigoya: searchEchigoya,
    "five-g": searchFiveG,
    implant4: searchImplant4,
    jimoty: searchJimoty,
    mercari: searchMercari,
    offmall: searchOffmall,
    qsic: searchQsic,
    "craigslist-east": searchCraigslistEast,
    "craigslist-la": searchCraigslistLa,
    "craigslist-sfbay": searchCraigslistSfbay,
    robotspeak: searchRobotSpeak,
    "mission-synths": searchMissionSynths,
    "starving-musician": searchStarvingMusician,
    "bananas-at-large": searchBananasAtLarge,
    "gelb-music": searchGelbMusic,
    rakuma: searchRakuma,
    reverb: searchReverb,
    "reverb-us": searchReverbUs,
    "reverb-uk": searchReverbUk,
    "yahoo-auctions": searchYahooAuctions,
    "yahoo-fleamarket": searchYahooFleamarket,
  }[sourceId] || null;
}

function hasEbayCredentials() {
  return Boolean(EBAY_CLIENT_ID && EBAY_CLIENT_SECRET);
}

// ---------------------------------------------------------------------------
// Gear Index — daily going-rate snapshots per model x region.
// Aggregate stats only are stored (median/quartiles/counts), never listing
// snapshots, so the index stays inside the live-search legal posture.
// Methodology and ops: docs/gear-index.md

let gearIndexCatalogCache = null;
let gearIndexRotation = null;
let gearIndexFxCache = { rates: null, fetchedAt: 0 };
let gearIndexLastRun = null;
const GEAR_INDEX_FX_TTL_MS = 12 * 60 * 60 * 1000;

function loadGearIndexCatalog() {
  if (!gearIndexCatalogCache) {
    const catalog = JSON.parse(readFileSync(GEAR_INDEX_CATALOG_FILE, "utf8"));
    const errors = validateGearIndexCatalog(catalog);
    if (errors.length > 0) {
      throw new Error(`src/gear-index/catalog.json is invalid: ${errors.join("; ")}`);
    }
    gearIndexCatalogCache = catalog;
  }
  return gearIndexCatalogCache;
}

async function getGearIndexFxRates() {
  const now = Date.now();
  if (gearIndexFxCache.rates && now - gearIndexFxCache.fetchedAt < GEAR_INDEX_FX_TTL_MS) {
    return gearIndexFxCache.rates;
  }

  const providers = [
    async () => {
      const response = await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY,GBP");
      if (!response.ok) throw new Error(`frankfurter responded ${response.status}`);
      const payload = await response.json();
      return { JPY: Number(payload?.rates?.JPY), GBP: Number(payload?.rates?.GBP) };
    },
    async () => {
      const response = await fetch("https://open.er-api.com/v6/latest/USD");
      if (!response.ok) throw new Error(`er-api responded ${response.status}`);
      const payload = await response.json();
      return { JPY: Number(payload?.rates?.JPY), GBP: Number(payload?.rates?.GBP) };
    },
  ];

  for (const provider of providers) {
    try {
      const rates = await provider();
      if (Number.isFinite(rates.JPY) && Number.isFinite(rates.GBP)) {
        gearIndexFxCache = { rates, fetchedAt: now };
        return rates;
      }
    } catch {
      // Fall through to the next provider; stale or empty rates are handled below.
    }
  }

  return gearIndexFxCache.rates || {};
}

async function runGearIndexPair({ modelSlug, regionId }, options = {}) {
  const catalog = loadGearIndexCatalog();
  const model = catalog.find((entry) => entry.slug === modelSlug);
  const region = getGearIndexRegion(regionId);
  if (!model) throw new Error(`Unknown gear index model: ${modelSlug}`);
  if (!region) throw new Error(`Unknown gear index region: ${regionId}`);

  const fxRates = await getGearIndexFxRates();
  // The US index is national. Keep its complete source set without weakening public region validation.
  const batches = await Promise.all(groupSourcesByRegion(region.sources, region.searchRegion).map(async (group) => {
    const params = new URLSearchParams({ terms: model.terms.join("|"), sources: group.sources.join("|"),
      region: group.region, categoryIntent: model.categoryIntent || "synthesizers", maxPrice: "0" });
    const response = await fetch(`http://127.0.0.1:${PORT}/api/search?${params}`, { cache: "no-store", timeoutMs: 65_000 });
    if (!response.ok) throw new Error(`Gear index search failed with ${response.status}.`);
    return response.json();
  }));
  const payload = { listings: [...new Map(batches.flatMap((batch) => batch.listings || []).map((listing) => [listing.id, listing])).values()],
    meta: { errors: batches.flatMap((batch) => batch.meta?.errors || []), sourceStats: batches.flatMap((batch) => batch.meta?.sourceStats || []) } };
  const row = buildGearIndexRow({
    model,
    region,
    listings: Array.isArray(payload.listings) ? payload.listings : [],
    fxRates,
  });

  if (!options.dryRun) {
    await storeGearIndexRow(row);
  }

  gearIndexLastRun = {
    modelSlug,
    regionId,
    day: row.day,
    sampleCount: row.sampleCount,
    ranAt: new Date().toISOString(),
    dryRun: Boolean(options.dryRun),
  };
  return row;
}

function gearIndexRowToSupabase(row) {
  return {
    model_slug: row.modelSlug,
    region: row.region,
    day: row.day,
    currency: row.currency,
    sample_count: row.sampleCount,
    trimmed_count: row.trimmedCount,
    median_price: row.medianPrice,
    p25_price: row.p25Price,
    p75_price: row.p75Price,
    min_price: row.minPrice,
    max_price: row.maxPrice,
    usd_median: row.usdMedian,
    fx_rate_usd: row.fxRateUsd,
    source_count: row.sourceCount,
    source_breakdown: row.sourceBreakdown,
    updated_at: new Date().toISOString(),
  };
}

function supabaseRowToGearIndex(row) {
  return {
    modelSlug: row.model_slug,
    region: row.region,
    day: row.day,
    currency: row.currency,
    sampleCount: row.sample_count,
    trimmedCount: row.trimmed_count,
    medianPrice: row.median_price === null ? null : Number(row.median_price),
    p25Price: row.p25_price === null ? null : Number(row.p25_price),
    p75Price: row.p75_price === null ? null : Number(row.p75_price),
    minPrice: row.min_price === null ? null : Number(row.min_price),
    maxPrice: row.max_price === null ? null : Number(row.max_price),
    usdMedian: row.usd_median === null ? null : Number(row.usd_median),
    fxRateUsd: row.fx_rate_usd === null ? null : Number(row.fx_rate_usd),
    sourceCount: row.source_count,
    sourceBreakdown: row.source_breakdown || {},
    updatedAt: row.updated_at,
  };
}

async function readGearIndexFileState() {
  try {
    const payload = JSON.parse(await readFile(GEAR_INDEX_DATA_FILE, "utf8"));
    return { rows: payload.rows && typeof payload.rows === "object" ? payload.rows : {} };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return { rows: {} };
  }
}

async function storeGearIndexRow(row) {
  if (isSupabaseCloudEnabled()) {
    await supabaseRequest("/rest/v1/gear_index_daily", {
      method: "POST",
      headers: { prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify([gearIndexRowToSupabase(row)]),
    });
    return;
  }

  const state = await readGearIndexFileState();
  await mkdir(join(ROOT, "data"), { recursive: true });
  const { dropped, ...storedRow } = row;
  state.rows[`${row.modelSlug}|${row.region}|${row.day}`] = {
    ...storedRow,
    updatedAt: new Date().toISOString(),
  };
  await writeFile(GEAR_INDEX_DATA_FILE, `${JSON.stringify({ app: "Brrtz", type: "gear-index-daily", rows: state.rows }, null, 2)}\n`);
}

async function readGearIndexRows(sinceDay) {
  if (isSupabaseCloudEnabled()) {
    const rows = await supabaseRequest(
      `/rest/v1/gear_index_daily?day=gte.${encodeURIComponent(sinceDay)}&order=day.desc&limit=5000`
    );
    return Array.isArray(rows) ? rows.map(supabaseRowToGearIndex) : [];
  }

  const state = await readGearIndexFileState();
  return Object.values(state.rows).filter((row) => row.day >= sinceDay);
}

// Chooses the pair whose stored snapshot is oldest (or missing) instead of
// walking an in-memory cursor. The scheduler runs in-process, so a Railway
// redeploy restarts it — a cursor would resume at pair 0 every time and the
// tail of the rotation would never be sampled. Reading history makes the
// rotation restart-proof and self-healing after any gap.
async function nextGearIndexPair() {
  const plan = buildGearIndexPlan(loadGearIndexCatalog());

  try {
    const sinceDay = new Date(Date.now() - GEAR_INDEX_ROTATION_WINDOW_DAYS * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const rows = await readGearIndexRows(sinceDay);
    const pair = selectStalestGearIndexPair(plan, rows);
    if (pair) return pair;
  } catch (error) {
    console.warn(`Gear index rotation could not read history, falling back to cursor: ${error instanceof Error ? error.message : error}`);
  }

  if (!gearIndexRotation) {
    gearIndexRotation = { plan, cursor: 0 };
  }
  const fallbackPair = gearIndexRotation.plan[gearIndexRotation.cursor % gearIndexRotation.plan.length];
  gearIndexRotation.cursor += 1;
  return fallbackPair;
}

async function handleGearIndexJob(request, url, response) {
  if (!isAuthorizedOpsRequest(request)) {
    sendJson(response, 403, { error: "forbidden" });
    return;
  }

  if (!["GET", "POST"].includes(request.method)) {
    response.writeHead(405, {
      "allow": "GET, POST",
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  const dryRun = url.searchParams.get("dryRun") === "true";
  const modelSlug = url.searchParams.get("model") || "";
  const regionId = url.searchParams.get("region") || "";
  const runAll = url.searchParams.get("all") === "true";
  const startedAt = Date.now();
  const rows = [];
  const errors = [];

  let pairs;
  if (runAll) {
    pairs = buildGearIndexPlan(loadGearIndexCatalog());
  } else if (modelSlug || regionId) {
    if (!modelSlug || !regionId) {
      sendJson(response, 400, { error: "invalid_pair", message: "Pass both model and region, or neither." });
      return;
    }
    pairs = [{ modelSlug, regionId }];
  } else {
    pairs = [await nextGearIndexPair()];
  }

  for (const pair of pairs) {
    try {
      rows.push(await runGearIndexPair(pair, { dryRun }));
    } catch (error) {
      errors.push({ ...pair, message: error instanceof Error ? error.message : String(error) });
    }
  }

  sendJson(response, 200, {
    ok: errors.length === 0,
    dryRun,
    storage: isSupabaseCloudEnabled() ? "supabase" : "file",
    durationMs: Date.now() - startedAt,
    rows,
    errors,
  });
}

async function handleGearIndexRead(url, response) {
  const requestedDays = Number(url.searchParams.get("days"));
  const days = Number.isFinite(requestedDays) && requestedDays > 0 ? Math.min(Math.floor(requestedDays), 400) : 7;
  const sinceDay = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const catalog = loadGearIndexCatalog();
  const rows = await readGearIndexRows(sinceDay);

  sendJson(response, 200, {
    catalog: catalog.map((model) => ({
      slug: model.slug,
      name: model.name,
      categoryIntent: model.categoryIntent || "synthesizers",
      valueAnchors: model.valueAnchors || [],
    })),
    regions: GEAR_INDEX_REGIONS.map((region) => ({
      id: region.id,
      label: region.label,
      currency: region.currency,
    })),
    rows,
    sinceDay,
    storage: isSupabaseCloudEnabled() ? "supabase" : "file",
    scheduler: {
      enabled: GEAR_INDEX_SCHEDULER_ENABLED,
      intervalMinutes: GEAR_INDEX_INTERVAL_MINUTES,
      lastRun: gearIndexLastRun,
    },
  });
}

function startGearIndexScheduler() {
  if (!GEAR_INDEX_SCHEDULER_ENABLED) return;

  let plan;
  try {
    plan = buildGearIndexPlan(loadGearIndexCatalog());
  } catch (error) {
    console.warn(`Gear index scheduler disabled: ${error instanceof Error ? error.message : error}`);
    return;
  }

  const intervalMs = GEAR_INDEX_INTERVAL_MINUTES * 60 * 1000;
  const tick = async () => {
    let pair;
    try {
      pair = await nextGearIndexPair();
    } catch (error) {
      console.warn(`Gear index rotation failed to pick a pair: ${error instanceof Error ? error.message : error}`);
      setTimeout(tick, intervalMs).unref();
      return;
    }

    try {
      const row = await runGearIndexPair(pair);
      const priceNote = row.medianPrice === null
        ? "below sample floor"
        : `median ${row.medianPrice} ${row.currency}`;
      console.log(`Gear index: ${pair.modelSlug}/${pair.regionId} n=${row.sampleCount}, ${priceNote}`);
    } catch (error) {
      console.warn(`Gear index snapshot failed for ${pair.modelSlug}/${pair.regionId}: ${error instanceof Error ? error.message : error}`);
    } finally {
      setTimeout(tick, intervalMs).unref();
    }
  };

  setTimeout(tick, 2 * 60 * 1000).unref();
  console.log(`Gear index scheduler on: one snapshot every ${GEAR_INDEX_INTERVAL_MINUTES} min across ${plan.length} model x region pairs.`);
}

function isAuthorizedOpsRequest(request) {
  if (JOB_TOKEN) {
    const authorization = request.headers.authorization || "";
    return authorization === `Bearer ${JOB_TOKEN}`;
  }

  const address = request.socket?.remoteAddress || "";
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
}

function sendCloudSetupError(response, error) {
  const message = error instanceof Error ? error.message : String(error);
  const isMissingProfileTable = message.includes("user_profiles") && message.includes("PGRST205");

  if (isMissingProfileTable) {
    sendJson(response, 424, {
      error: "cloud_profile_setup_required",
      message: "Run the user_profiles SQL from docs/supabase-alpha-cloud-sync.md, then restart Brrtz.",
    });
    return;
  }

  throw error;
}

async function readCloudProfile(cloudUser = getCloudUser()) {
  if (isSupabaseCloudEnabled()) {
    return readSupabaseUserProfile(cloudUser);
  }

  return createCloudProfileState({ user: cloudUser });
}

async function writeCloudProfile(cloudUser = getCloudUser(), payload = {}) {
  const nextProfile = createCloudProfileState({
    ...payload,
    user: cloudUser,
  });

  if (isSupabaseCloudEnabled()) {
    return writeSupabaseUserProfile(nextProfile);
  }

  return nextProfile;
}

async function readCloudSavedSearches(cloudUser = getCloudUser()) {
  if (isSupabaseCloudEnabled()) {
    return readSupabaseSavedSearches(cloudUser);
  }

  try {
    const cloudState = JSON.parse(await readFile(cloudSavedSearchFile(cloudUser), "utf8"));
    return createCloudSavedSearchState(cloudState, cloudUser);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    const emptyState = createCloudSavedSearchState({}, cloudUser);
    return emptyState;
  }
}

async function writeCloudSavedSearches(payload, cloudUser = getCloudUser()) {
  if (isSupabaseCloudEnabled()) {
    return writeSupabaseSavedSearches(payload, cloudUser);
  }

  return updateJsonFile(cloudSavedSearchFile(cloudUser), (current) => mergeSavedSearchMutation(current, payload));
}

function cloudSavedSearchFile(user) {
  return user.id === CLOUD_PROFILE_USER_ID ? CLOUD_DATA_FILE
    : join(DATA_DIR, `saved-searches-${createHash("sha256").update(user.id).digest("hex")}.json`);
}

async function readJsonBody(request, options = {}) {
  const maxBytes = Number(options.maxBytes) || 1_000_000;
  const tooLargeMessage = options.tooLargeMessage || "Cloud saved-search payload is too large.";
  const chunks = [];
  let bytes = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > maxBytes) {
      throw new Error(tooLargeMessage);
    }
    chunks.push(buffer);
  }

  const body = Buffer.concat(chunks).toString("utf8");
  if (!body.trim()) return {};
  return JSON.parse(body);
}

function createCurationNoiseRecord(payload = {}) {
  const now = new Date().toISOString();
  const listing = normalizeCurationListingSnapshot(payload.listing || payload);
  const context = normalizeCurationContext(payload.context);

  return {
    type: "gear-scanner-noise-feedback",
    schemaVersion: 1,
    capturedAt: now,
    dedupeKey: createCurationDedupeKey(listing),
    listing,
    context,
    review: {
      status: "pending",
      reason: "",
      notes: "",
    },
  };
}

function normalizeCurationListingSnapshot(value = {}) {
  const listing = value && typeof value === "object" && !Array.isArray(value) ? value : {};

  return {
    id: trimCurationString(listing.id, 180),
    source: trimCurationString(listing.source, 80),
    region: trimCurationString(listing.region, 80),
    currency: trimCurationString(listing.currency, 12),
    title: trimCurationString(listing.title, 600),
    price: normalizeNullableNumber(listing.price),
    condition: trimCurationString(listing.condition, 120),
    listedAt: trimCurationString(listing.listedAt, 80),
    url: normalizeCurationUrl(listing.url),
    image: normalizeCurationUrl(listing.image),
    shop: trimCurationString(listing.shop, 180),
    categoryId: trimCurationString(listing.categoryId, 120),
    categoryPath: Array.isArray(listing.categoryPath)
      ? listing.categoryPath.map((item) => trimCurationString(item, 120)).filter(Boolean).slice(0, 8)
      : [],
  };
}

function normalizeCurationContext(value = {}) {
  const context = value && typeof value === "object" && !Array.isArray(value) ? value : {};

  return {
    page: trimCurationString(context.page, 80),
    viewMode: trimCurationString(context.viewMode, 40),
    categoryIntent: trimCurationString(context.categoryIntent, 80),
    regionId: trimCurationString(context.regionId, 80),
    searchTerms: Array.isArray(context.searchTerms)
      ? context.searchTerms.map((item) => trimCurationString(item, 120)).filter(Boolean).slice(0, 12)
      : [],
    sourceFilter: Array.isArray(context.sourceFilter)
      ? context.sourceFilter.map((item) => trimCurationString(item, 80)).filter(Boolean).slice(0, 24)
      : [],
  };
}

function trimCurationString(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function normalizeNullableNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeCurationUrl(value) {
  const url = trimCurationString(value, 1200);
  if (!url) return "";

  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function createCurationDedupeKey(listing) {
  const stableSourceKey = [listing.source, listing.id || listing.url]
    .filter(Boolean)
    .join(":")
    .toLowerCase();
  if (stableSourceKey) return stableSourceKey;

  return [listing.source, listing.title]
    .filter(Boolean)
    .join(":")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

async function appendCurationNoiseRecord(record) {
  await mkdir(join(ROOT, "ops", "curation"), { recursive: true });
  const size = await stat(CURATION_NOISE_INBOX_FILE).then((value) => value.size).catch((error) => {
    if (error.code !== "ENOENT") throw error; return 0;
  });
  if (size >= 10 * 1024 * 1024) throw new Error("Curation inbox needs archival before accepting more reports.");
  await appendFile(CURATION_NOISE_INBOX_FILE, `${JSON.stringify(record)}\n`, "utf8");
}

function createCloudSavedSearchState(payload = {}, cloudUser = getCloudUser()) {
  const now = new Date().toISOString();
  const user = normalizeCloudUser(cloudUser);
  const profiles = Array.isArray(payload.profiles)
    ? payload.profiles
      .filter((profile) => profile && typeof profile === "object")
      .map((profile) => ({
        ...profile,
        userId: user.id,
      }))
    : [];

  return {
    app: "Brrtz",
    type: "saved-searches",
    schemaVersion: Number(payload.schemaVersion) || 1,
    storage: isSupabaseCloudEnabled() ? "supabase" : "cloud-emulator",
    user,
    updatedAt: now,
    profiles,
    syncProtocol: 1,
    revision: Number(payload.revision) || 0,
    deletedIds: Array.isArray(payload.deletedIds) ? payload.deletedIds.filter((id) => typeof id === "string") : [],
  };
}

function isSupabaseCloudEnabled() {
  return CLOUD_PROVIDER === "supabase" && Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
}

function createCloudProfileState(payload = {}) {
  const now = new Date().toISOString();
  const user = normalizeCloudUser(payload.user);

  return {
    app: "Brrtz",
    type: "user-profile",
    schemaVersion: Number(payload.schemaVersion) || 1,
    storage: isSupabaseCloudEnabled() ? "supabase" : "cloud-emulator",
    user,
    invite: {
      required: REQUIRE_INVITE,
      status: payload.invite?.status || "not_required",
    },
    preferences: normalizePreferences(payload.preferences),
    updatedAt: normalizeIsoField(payload.updatedAt || now),
  };
}

async function readSupabaseSavedSearches(cloudUser = getCloudUser()) {
  const snapshot = await supabaseRequest("/rest/v1/rpc/brrtz_sync_saved_searches", {
    method: "POST", body: JSON.stringify({ p_user_id: cloudUser.id }),
  });
  return createCloudSavedSearchState({
    storage: "supabase",
    user: cloudUser,
    profiles: snapshot.rows.map(rowToSavedSearchProfile),
    revision: snapshot.revision,
  }, cloudUser);
}

async function writeSupabaseSavedSearches(payload = {}, cloudUser = getCloudUser()) {
  const state = createCloudSavedSearchState({
    ...payload,
    storage: "supabase",
    user: cloudUser,
  }, cloudUser);
  const userId = state.user.id;
  const rows = state.profiles.map((profile) => savedSearchProfileToRow(profile, userId));

  const snapshot = await supabaseRequest("/rest/v1/rpc/brrtz_sync_saved_searches", {
    method: "POST",
    body: JSON.stringify({ p_user_id: userId, p_revision: state.revision, p_rows: rows,
      p_deleted_ids: state.deletedIds.map((id) => createSupabaseSavedSearchRowId({ id }, userId)) }),
  });
  if (snapshot.conflict) return snapshot;

  return createCloudSavedSearchState({
    storage: "supabase",
    user: state.user,
    profiles: snapshot.rows.map(rowToSavedSearchProfile),
    revision: snapshot.revision,
  }, state.user);
}

async function fetchSupabaseSavedSearchRows(userId = CLOUD_PROFILE_USER_ID) {
  const encodedUserId = encodeURIComponent(userId);
  const query = `/rest/v1/saved_searches?user_id=eq.${encodedUserId}&deleted_at=is.null&order=updated_at.desc`;
  const rows = await supabaseRequest(query);
  return Array.isArray(rows) ? rows : [];
}

async function getRequestCloudUser(request) {
  const token = getBearerToken(request);
  if (!token) {
    if (isSupabaseCloudEnabled() || (SUPABASE_URL && SUPABASE_ANON_KEY)) {
      throw new AuthVerificationError("Sign in is required to use Brrtz cloud sync.");
    }
    return getCloudUser();
  }

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    if (REQUIRE_INVITE && isSupabaseCloudEnabled()) {
      throw new AuthVerificationError("Brrtz cloud auth is not configured for invite-only sync.");
    }
    return getCloudUser();
  }

  try {
    const cloudUser = await fetchSupabaseAuthUser(token);
    await assertUserInvite(cloudUser);
    return cloudUser;
  } catch (error) {
    if (error instanceof AuthVerificationError) throw error;
    console.warn("Supabase auth verification failed.", error);
    throw new AuthVerificationError("Your cloud session could not be verified. Sign out and sign in again.");
  }
}

class AuthVerificationError extends Error {}

function getBearerToken(request) {
  const authorization = request.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function fetchSupabaseAuthUser(accessToken) {
  const baseUrl = SUPABASE_URL.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Supabase auth verification responded with ${response.status}: ${message || response.statusText}`);
  }

  const user = await response.json();
  return normalizeCloudUser({
    id: user.id,
    email: user.email,
    name: user.user_metadata?.name || user.email || CLOUD_PROFILE_NAME,
  });
}

async function assertUserInvite(cloudUser) {
  if (!REQUIRE_INVITE || !isSupabaseCloudEnabled()) return;

  const invitedEmail = normalizeEmail(cloudUser.email);
  const rows = await supabaseRequest("/rest/v1/alpha_invites?status=eq.active&select=email&limit=1000");
  const isInvited = Array.isArray(rows)
    && rows.some((row) => normalizeEmail(row.email) === invitedEmail);

  if (isInvited) return;

  throw new AuthVerificationError("This Brrtz alpha is invite-only. Ask Craig to add your email to the invite list.");
}

async function readSupabaseUserProfile(cloudUser = getCloudUser()) {
  const rows = await supabaseRequest(`/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(cloudUser.id)}&limit=1`);
  if (Array.isArray(rows) && rows[0]) {
    return rowToCloudProfile(rows[0], cloudUser);
  }

  return writeSupabaseUserProfile(createCloudProfileState({
    user: cloudUser,
    invite: {
      required: REQUIRE_INVITE,
      status: REQUIRE_INVITE ? "active" : "not_required",
    },
    preferences: {},
  }));
}

async function writeSupabaseUserProfile(profileState) {
  const state = createCloudProfileState(profileState);
  const rows = await supabaseRequest("/rest/v1/user_profiles?on_conflict=user_id", {
    method: "POST",
    headers: {
      prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify([{
      user_id: state.user.id,
      email: state.user.email,
      name: state.user.name,
      preferences: state.preferences,
      invite_status: state.invite.status,
      updated_at: state.updatedAt,
    }]),
  });

  return Array.isArray(rows) && rows[0] ? rowToCloudProfile(rows[0], state.user) : state;
}

function rowToCloudProfile(row, fallbackUser = getCloudUser()) {
  const user = normalizeCloudUser({
    id: row.user_id || fallbackUser.id,
    email: row.email || fallbackUser.email,
    name: row.name || fallbackUser.name,
  });

  return createCloudProfileState({
    user,
    invite: {
      required: REQUIRE_INVITE,
      status: row.invite_status || (REQUIRE_INVITE ? "active" : "not_required"),
    },
    preferences: row.preferences || {},
    updatedAt: row.updated_at,
  });
}

async function supabaseRequest(path, options = {}) {
  const baseUrl = SUPABASE_URL.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      // Opaque secret keys are API keys, not JWT bearer tokens.
      ...(!SUPABASE_SERVICE_ROLE_KEY.startsWith("sb_secret_")
        ? { authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }
        : {}),
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    const message = await response.text();
    if (path.startsWith("/rest/v1/rpc/brrtz_") && response.status === 404) {
      const error = new Error("Database migration required."); error.code = "migration_required"; throw error;
    }
    throw new Error(`Supabase cloud sync responded with ${response.status}: ${message || response.statusText}`);
  }

  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function getCloudUser() {
  return normalizeCloudUser({
    id: CLOUD_PROFILE_USER_ID,
    email: CLOUD_PROFILE_EMAIL,
    name: CLOUD_PROFILE_NAME,
  });
}

function normalizeCloudUser(user = {}) {
  return {
    id: typeof user.id === "string" && user.id.trim() ? user.id.trim() : CLOUD_PROFILE_USER_ID,
    email: normalizeEmail(user.email) || CLOUD_PROFILE_EMAIL,
    name: typeof user.name === "string" && user.name.trim() ? user.name.trim() : CLOUD_PROFILE_NAME,
  };
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizePreferences(preferences = {}) {
  const currency = ["USD", "JPY", "GBP"].includes(preferences.currency) ? preferences.currency : undefined;
  const jpyPerUsd = Number(preferences.jpyPerUsd);
  const theme = ["light", "dark"].includes(preferences.theme) ? preferences.theme : undefined;
  const watchedListingIds = Array.isArray(preferences.watchedListingIds)
    ? { watchedListingIds: normalizeArrayField(preferences.watchedListingIds) }
    : {};
  const watchedListingLedger = preferences.watchedListingLedger && typeof preferences.watchedListingLedger === "object" && !Array.isArray(preferences.watchedListingLedger)
    ? { watchedListingLedger: preferences.watchedListingLedger }
    : {};
  const feedbackRules = preferences.feedbackRules && typeof preferences.feedbackRules === "object" && !Array.isArray(preferences.feedbackRules)
    ? { feedbackRules: preferences.feedbackRules }
    : {};

  return {
    ...(typeof preferences.regionId === "string" && preferences.regionId.trim() ? { regionId: preferences.regionId.trim() } : {}),
    ...(currency ? { currency } : {}),
    ...(Number.isFinite(jpyPerUsd) && jpyPerUsd > 0 ? { jpyPerUsd } : {}),
    ...(theme ? { theme } : {}),
    ...(["grid", "list", "gallery"].includes(preferences.resultView) ? { resultView: preferences.resultView } : {}),
    ...(typeof preferences.gearMode === "boolean" ? { gearMode: preferences.gearMode } : {}),
    ...(Array.isArray(preferences.defaultSources) ? { defaultSources: normalizeArrayField(preferences.defaultSources) } : {}),
    ...watchedListingIds,
    ...watchedListingLedger,
    ...feedbackRules,
  };
}

function savedSearchProfileToRow(profile, userId = CLOUD_PROFILE_USER_ID) {
  return {
    id: createSupabaseSavedSearchRowId(profile, userId),
    user_id: userId,
    schema_version: Number(profile.schemaVersion) || 1,
    name: String(profile.name || "Untitled Search"),
    terms: normalizeArrayField(profile.terms),
    excludes: normalizeArrayField(profile.excludes),
    noise_terms: normalizeArrayField(profile.noiseTerms),
    sources: normalizeArrayField(profile.sources),
    region_id: sanitizeRegionId(profile.regionId),
    category_intent: sanitizeCategoryIntent(profile.categoryIntent),
    max_price: Number(profile.maxPrice || 0),
    alert_mode: String(profile.alertMode || "immediate"),
    alerts_enabled: Boolean(profile.alertsEnabled),
    created_at: normalizeIsoField(profile.createdAt),
    updated_at: normalizeIsoField(profile.updatedAt),
    deleted_at: normalizeNullableIsoField(profile.deletedAt),
    last_scanned_at: normalizeNullableIsoField(profile.lastScannedAt),
    last_match_count: Number(profile.lastMatchCount || 0),
    last_new_count: Number(profile.lastNewCount || 0),
    last_source_count: Number(profile.lastSourceCount || 0),
    last_scan_status: profile.lastScanStatus ? String(profile.lastScanStatus) : null,
  };
}

function rowToSavedSearchProfile(row) {
  const syncedAt = normalizeIsoField(row.updated_at);
  const userId = String(row.user_id || CLOUD_PROFILE_USER_ID);

  return {
    id: stripSupabaseSavedSearchRowId(row.id, userId) || createServerSearchId(row.name),
    schemaVersion: Number(row.schema_version) || 1,
    userId,
    name: String(row.name || "Untitled Search"),
    terms: normalizeArrayField(row.terms),
    excludes: normalizeArrayField(row.excludes),
    noiseTerms: normalizeArrayField(row.noise_terms),
    sources: normalizeArrayField(row.sources),
    ...(row.region_id ? { regionId: row.region_id } : {}),
    ...(row.category_intent ? { categoryIntent: row.category_intent } : {}),
    maxPrice: Number(row.max_price || 0),
    alertMode: String(row.alert_mode || "immediate"),
    alertsEnabled: Boolean(row.alerts_enabled),
    createdAt: normalizeIsoField(row.created_at),
    updatedAt: syncedAt,
    deletedAt: row.deleted_at || null,
    sync: {
      provider: "supabase",
      remoteId: String(row.id || ""),
      status: "synced",
      lastSyncedAt: syncedAt,
      lastLocalChangeAt: syncedAt,
    },
    lastScannedAt: row.last_scanned_at || null,
    lastMatchCount: Number(row.last_match_count || 0),
    lastNewCount: Number(row.last_new_count || 0),
    lastSourceCount: Number(row.last_source_count || 0),
    lastScanStatus: row.last_scan_status || null,
  };
}

function createSupabaseSavedSearchRowId(profile, userId) {
  const profileId = String(profile.id || profile.sync?.remoteId || createServerSearchId(profile.name));
  if (profileId.startsWith(`${userId}:`)) return profileId;
  return `${userId}:${profileId}`;
}

function stripSupabaseSavedSearchRowId(rowId, userId) {
  const value = String(rowId || "");
  const prefix = `${userId}:`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function normalizeArrayField(value) {
  return Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter(Boolean)
    : [];
}

function normalizeIsoField(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function normalizeNullableIsoField(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function createServerSearchId(name = "search") {
  const slug = String(name).toLocaleLowerCase("ja-JP").normalize("NFKC")
    .replace(/[^a-z0-9ぁ-んァ-ン一-龯]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42) || "search";
  return `search_${slug}_${Date.now().toString(36)}`;
}

async function handleSearch(url, response) {
  const terms = createSourceSearchTerms(splitParam(url.searchParams.get("terms")));
  const excludes = splitParam(url.searchParams.get("excludes"));
  const categoryIntent = sanitizeCategoryIntent(url.searchParams.get("categoryIntent"));
  const maxPrice = Number(url.searchParams.get("maxPrice") || 0);
  let sources = splitParam(url.searchParams.get("sources"));
  const requestedRegionId = url.searchParams.get("region");
  const regionId = sanitizeRegionId(requestedRegionId);
  try { sources = selectRegionSources(requestedRegionId || regionId, sources); }
  catch {
    sendJson(response, 400, { error: "invalid_region_sources" });
    return;
  }
  const regionCurrency = getRegionCurrency(regionId);
  const wantsDigimart = sources.length === 0 || sources.includes("digimart");
  const wantsEchigoya = sources.length === 0 || sources.includes("echigoya");
  const wantsFiveG = sources.length === 0 || sources.includes("five-g");
  const wantsImplant4 = sources.length === 0 || sources.includes("implant4");
  const wantsQsic = sources.length === 0 || sources.includes("qsic");
  const wantsCraigslistSfbay = sources.length === 0 || sources.includes("craigslist-sfbay");
  const wantsCraigslistLa = sources.length === 0 || sources.includes("craigslist-la");
  const wantsCraigslistEast = sources.length === 0 || sources.includes("craigslist-east");
  const wantsEbayUs = sources.length === 0 || sources.includes("ebay-us");
  const wantsEbayUk = sources.length === 0 || sources.includes("ebay-uk");
  const wantsSweetwaterUsed = sources.length === 0 || sources.includes("sweetwater-used");
  const wantsGuitarCenterUsed = sources.length === 0 || sources.includes("guitar-center-used");
  const wantedBayAreaStoreSources = getWantedBayAreaStoreSources(sources, regionId);
  const wantsMainDrag = sources.includes("main-drag") || (sources.length === 0 && regionId === "east-coast");
  const wantsRogueMusic = sources.includes("rogue-music") || (sources.length === 0 && regionId === "east-coast");
  const wantsThreeWave = sources.includes("three-wave") || (sources.length === 0 && regionId === "east-coast");
  const wantsAltoMusic = sources.includes("alto-music") || (sources.length === 0 && regionId === "east-coast");
  const wantsToneTweakers = sources.includes("tone-tweakers") || (sources.length === 0 && regionId === "east-coast");
  const wantedEastCoastStoreSources = getWantedEastCoastStoreSources(sources, regionId);
  const wantsJimoty = sources.length === 0 || sources.includes("jimoty");
  const wantsMercari = sources.length === 0 || sources.includes("mercari");
  const wantsOffmall = sources.length === 0 || sources.includes("offmall") || sources.includes("hardoff");
  const wantsRakuma = sources.length === 0 || sources.includes("rakuma");
  const wantsReverb = sources.length === 0 || sources.includes("reverb");
  const wantsReverbUs = sources.length === 0 || sources.includes("reverb-us");
  const wantsReverbUk = sources.length === 0 || sources.includes("reverb-uk");
  const wantsYahooAuctions = sources.length === 0 || sources.includes("yahoo-auctions");
  const wantsYahooFleamarket = sources.length === 0 || sources.includes("yahoo-fleamarket");
  const startedAt = new Date();

  if ((!wantsDigimart && !wantsEchigoya && !wantsFiveG && !wantsImplant4 && !wantsQsic && !wantsCraigslistSfbay && !wantsCraigslistLa && !wantsCraigslistEast && !wantsEbayUs && !wantsEbayUk && !wantsSweetwaterUsed && !wantsGuitarCenterUsed && wantedBayAreaStoreSources.length === 0 && !wantsMainDrag && !wantsRogueMusic && !wantsThreeWave && !wantsAltoMusic && !wantsToneTweakers && wantedEastCoastStoreSources.length === 0 && !wantsJimoty && !wantsMercari && !wantsOffmall && !wantsRakuma && !wantsReverb && !wantsReverbUs && !wantsReverbUk && !wantsYahooAuctions && !wantsYahooFleamarket) || terms.length === 0) {
    sendJson(response, 200, { listings: [], meta: createSearchMeta(startedAt, [], [], terms, { categoryIntent }) });
    return;
  }

  const listingsById = new Map();
  const sourceStats = [];
  const errors = [];
  const sourceTasks = [];

  if (wantsDigimart) {
    sourceTasks.push(Promise.resolve(createManualDigimartSourceResult(terms)));
  }

  if (wantsEchigoya) {
    sourceTasks.push(searchSourceTerms("echigoya", terms, searchEchigoya, {
      maxTerms: 3,
    }));
  }

  if (wantsFiveG) {
    sourceTasks.push(searchSourceTerms("five-g", terms, searchFiveG, {
      maxTerms: 3,
    }));
  }

  if (wantsImplant4) {
    sourceTasks.push(searchSourceTerms("implant4", terms, searchImplant4, {
      maxTerms: 3,
    }));
  }

  if (wantsQsic) {
    sourceTasks.push(searchSourceTerms("qsic", terms, searchQsic, {
      maxTerms: 3,
      termDelayMs: 350,
    }));
  }

  if (wantsCraigslistSfbay && isCraigslistLiveEnabled()) {
    sourceTasks.push(searchSourceTerms("craigslist-sfbay", terms, searchCraigslistSfbay, {
      maxTerms: 1,
      termDelayMs: 250,
    }));
  } else if (wantsCraigslistSfbay) {
    sourceTasks.push(Promise.resolve(createParkedCraigslistSourceResult("craigslist-sfbay", terms, CRAIGSLIST_SFBAY_BASE_URL, { maxPrice })));
  }

  if (wantsCraigslistLa && isCraigslistLiveEnabled()) {
    sourceTasks.push(searchSourceTerms("craigslist-la", terms, searchCraigslistLa, {
      maxTerms: 1,
      termDelayMs: 250,
    }));
  } else if (wantsCraigslistLa) {
    sourceTasks.push(Promise.resolve(createParkedCraigslistSourceResult("craigslist-la", terms, CRAIGSLIST_LA_BASE_URL, { maxPrice })));
  }

  if (wantsCraigslistEast && isCraigslistLiveEnabled()) {
    sourceTasks.push(searchSourceTerms("craigslist-east", terms, searchCraigslistEast, {
      maxTerms: 1,
      termDelayMs: 250,
    }));
  } else if (wantsCraigslistEast) {
    sourceTasks.push(Promise.resolve(createParkedCraigslistSourceResult("craigslist-east", terms, CRAIGSLIST_EAST_BASE_URL, { maxPrice })));
  }

  if (wantsEbayUs && hasEbayCredentials()) {
    sourceTasks.push(searchSourceTerms("ebay-us", terms, searchEbayUs, {
      maxTerms: EBAY_TERM_LIMIT,
      termDelayMs: 0,
    }));
  } else if (wantsEbayUs) {
    sourceTasks.push(Promise.resolve(createPendingSourceResult("ebay-us", terms, EBAY_PENDING_MESSAGE)));
  }

  if (wantsEbayUk && hasEbayCredentials()) {
    sourceTasks.push(searchSourceTerms("ebay-uk", terms, searchEbayUk, {
      maxTerms: EBAY_TERM_LIMIT,
      termDelayMs: 0,
    }));
  } else if (wantsEbayUk) {
    sourceTasks.push(Promise.resolve(createPendingSourceResult("ebay-uk", terms, EBAY_PENDING_MESSAGE)));
  }

  if (wantsSweetwaterUsed) {
    sourceTasks.push(Promise.resolve(createManualSweetwaterSourceResult(terms)));
  }

  if (wantsGuitarCenterUsed) {
    sourceTasks.push(Promise.resolve(createManualGuitarCenterSourceResult(terms, { categoryIntent })));
  }

  for (const sourceId of wantedBayAreaStoreSources) {
    sourceTasks.push(searchSourceTerms(sourceId, terms, getBayAreaStoreSearchFn(sourceId), {
      maxTerms: 1,
      termDelayMs: 0,
    }));
  }

  if (wantsMainDrag) {
    sourceTasks.push(searchSourceTerms("main-drag", terms, searchMainDrag, {
      maxTerms: 1,
      termDelayMs: 0,
    }));
  }

  if (wantsRogueMusic) {
    sourceTasks.push(searchSourceTerms("rogue-music", terms, searchRogueMusic, {
      maxTerms: 1,
      termDelayMs: 0,
    }));
  }

  if (wantsThreeWave) {
    sourceTasks.push(searchSourceTerms("three-wave", terms, searchThreeWave, {
      maxTerms: 1,
      termDelayMs: 0,
    }));
  }

  if (wantsAltoMusic) {
    sourceTasks.push(searchSourceTerms("alto-music", terms, searchAltoMusic, {
      maxTerms: 1,
      termDelayMs: 0,
    }));
  }

  if (wantsToneTweakers) {
    sourceTasks.push(searchSourceTerms("tone-tweakers", terms, searchToneTweakers, {
      maxTerms: 1,
      termDelayMs: 0,
    }));
  }

  for (const sourceId of wantedEastCoastStoreSources) {
    sourceTasks.push(Promise.resolve(createManualEastCoastStoreSourceResult(sourceId, terms)));
  }

  if (wantsJimoty) {
    sourceTasks.push(searchSourceTerms("jimoty", terms, searchJimoty, {
      maxTerms: 3,
    }));
  }

  if (wantsOffmall) {
    sourceTasks.push(searchSourceTerms("offmall", terms, searchOffmall));
  }

  if (wantsRakuma) {
    sourceTasks.push(searchSourceTerms("rakuma", terms, searchRakuma));
  }

  if (wantsReverb) {
    sourceTasks.push(searchSourceTerms("reverb", terms, searchReverb, {
      maxTerms: REVERB_TERM_LIMIT,
    }));
  }

  if (wantsReverbUs) {
    sourceTasks.push(searchSourceTerms("reverb-us", terms, searchReverbUs, {
      maxTerms: REVERB_TERM_LIMIT,
    }));
  }

  if (wantsReverbUk) {
    sourceTasks.push(searchSourceTerms("reverb-uk", terms, searchReverbUk, {
      maxTerms: REVERB_TERM_LIMIT,
    }));
  }

  if (wantsYahooAuctions) {
    sourceTasks.push(searchSourceTerms("yahoo-auctions", terms, searchYahooAuctions, {
      context: { categoryIntent },
    }));
  }

  if (wantsYahooFleamarket) {
    sourceTasks.push(searchSourceTerms("yahoo-fleamarket", terms, searchYahooFleamarket));
  }

  if (wantsMercari) {
    sourceTasks.push(searchSourceTerms("mercari", terms, searchMercari, {
      maxTerms: MERCARI_TERM_LIMIT,
      termDelayMs: 0,
    }));
  }

  const sourceResults = await Promise.all(sourceTasks);
  for (const sourceResult of sourceResults) {
    sourceStats.push(sourceResult.stats);
    errors.push(...sourceResult.errors);
    collectFilteredListings(sourceResult.listings, listingsById, excludes, maxPrice);
  }

  const listings = [...listingsById.values()].sort(compareListingsBySourceDate);
  await hydrateRakumaThumbnails(listings.filter((listing) => listing.source === "rakuma"));
  const normalizedListings = attachNormalizedListings(listings, {
    regionId,
    currency: regionCurrency,
  });

  sendJson(response, 200, {
    listings: normalizedListings,
    meta: createSearchMeta(startedAt, sourceStats, errors, terms, { categoryIntent }),
  });
}

async function handleBrowse(url, response) {
  const startedAt = new Date();
  const categoryIntent = sanitizeCategoryIntent(url.searchParams.get("categoryIntent"));
  const excludes = splitParam(url.searchParams.get("excludes"));
  const maxPrice = Number(url.searchParams.get("maxPrice") || 0);
  const regionId = sanitizeRegionId(url.searchParams.get("region"));
  const regionCurrency = getRegionCurrency(regionId);
  const browseBrandTerms = createSourceSearchTerms([
    ...splitParam(url.searchParams.get("brandTerms")),
    ...splitParam(url.searchParams.get("brandTerm")),
  ]);
  const browseBrandMatchTerms = splitParam(url.searchParams.get("brandMatchTerms"));
  const browseBrandFilterTerms = browseBrandMatchTerms.length > 0 ? browseBrandMatchTerms : browseBrandTerms;
  const requestedBrandTermLimit = Number(url.searchParams.get("brandTermLimit") || 0);
  const brandTermLimit = Number.isFinite(requestedBrandTermLimit) && requestedBrandTermLimit > 0
    ? Math.min(Math.floor(requestedBrandTermLimit), BRAND_BROWSE_TERM_LIMIT)
    : Math.min(browseBrandTerms.length || 0, BRAND_BROWSE_TERM_LIMIT);
  const cursorValue = url.searchParams.get("cursor") || "";
  const cursorResult = parseBrowseCursor(cursorValue, { regionId, categoryIntent });
  const supportsDeepPagination = regionId === "japan" && browseBrandTerms.length === 0;
  if (!cursorResult.ok || (cursorValue && !supportsDeepPagination)) {
    sendJson(response, 400, {
      error: "invalid_browse_cursor",
      message: "The Gear Scanner cursor does not match this region and category.",
    });
    return;
  }
  const browsePage = cursorResult.state?.page || 1;
  const sourceStats = [];
  const errors = [];
  const listingsById = new Map();
  let deepPaginationHasMore = false;

  if (regionId === "japan") {
    if (browseBrandTerms.length > 0) {
      const sourceResult = await searchSourceTerms("yahoo-auctions", browseBrandTerms, searchYahooAuctions, {
        context: { categoryIntent },
        maxTerms: brandTermLimit,
        termDelayMs: 0,
      });
      sourceStats.push({
        ...sourceResult.stats,
        categoryIntent,
        searchedTerms: sourceResult.stats.searchedTerms || browseBrandTerms,
      });
      errors.push(...sourceResult.errors);
      collectFilteredListings(sourceResult.listings, listingsById, excludes, maxPrice, {
        includeTerms: browseBrandFilterTerms,
      });
    } else {
      const browseIntents = getYahooAuctionsBrowseCategoryIntents(categoryIntent);
      const categoryIntents = browseIntents.length > 0 ? browseIntents : [categoryIntent];
      const [browseResults, japanSourceResults] = await Promise.all([
        Promise.all(categoryIntents.map(async (browseIntent) => {
          const categoryId = getYahooAuctionsBrowseCategoryId(browseIntent);
          const browseTerms = getYahooAuctionsBrowseTerms(browseIntent);

          try {
            const pageResult = categoryId
              ? await browseYahooAuctionsCategory(browseIntent, {
                page: browsePage,
                includePagination: true,
              })
              : await browseYahooAuctionsCategoryTerms(browseIntent, {
                page: browsePage,
                includePagination: true,
              });
            return {
              listings: pageResult.listings,
              hasMore: pageResult.hasMore,
              stat: {
                source: "yahoo-auctions",
                status: "ok",
                searchedTerms: browseTerms,
                categoryIntent: browseIntent,
                categoryId,
                page: browsePage,
                rawCount: pageResult.listings.length,
              },
            };
          } catch (error) {
            return {
              error: {
                source: "yahoo-auctions",
                term: "",
                message: error instanceof Error ? error.message : "Unknown browse connector error",
              },
              stat: {
                source: "yahoo-auctions",
                status: "error",
                searchedTerms: browseTerms,
                categoryIntent: browseIntent,
                categoryId,
                rawCount: 0,
              },
            };
          }
        })),
        Promise.all(createJapanBrowseSourceTasks(categoryIntent, browsePage)),
      ]);

      for (const result of browseResults) {
        sourceStats.push(result.stat);
        if (result.error) {
          errors.push(result.error);
        } else {
          deepPaginationHasMore = deepPaginationHasMore || result.hasMore;
          collectFilteredListings(result.listings, listingsById, excludes, maxPrice);
        }
      }

      for (const sourceResult of japanSourceResults) {
        sourceStats.push({
          ...sourceResult.stats,
          categoryIntent,
        });
        errors.push(...sourceResult.errors);
        collectFilteredListings(sourceResult.listings, listingsById, excludes, maxPrice);
      }
    }
  } else if (isUsRegion(regionId) || regionId === "uk") {
    const browseTerms = browseBrandTerms.length > 0 ? browseBrandTerms : getUsBrowseTerms(categoryIntent);
    const browseTermLimit = browseBrandTerms.length > 0 ? brandTermLimit : US_BROWSE_TERM_LIMIT;
    const ebaySourceId = regionId === "uk" ? "ebay-uk" : "ebay-us";
    const ebaySearchFn = regionId === "uk" ? searchEbayUk : searchEbayUs;
    const reverbSourceId = regionId === "uk" ? "reverb-uk" : "reverb-us";
    const reverbSearchFn = regionId === "uk" ? searchReverbUk : searchReverbUs;
    const browseTasks = [];

    browseTasks.push(searchSourceTerms(reverbSourceId, browseTerms, reverbSearchFn, {
      maxTerms: browseTermLimit,
      termDelayMs: 0,
    }));

    if (hasEbayCredentials()) {
      browseTasks.push(searchSourceTerms(ebaySourceId, browseTerms, ebaySearchFn, {
        maxTerms: browseTermLimit,
        termDelayMs: 0,
      }));
    } else {
      browseTasks.push(Promise.resolve(createPendingSourceResult(ebaySourceId, browseTerms, EBAY_PENDING_MESSAGE)));
    }

    if (regionId === "bay-area") {
      for (const sourceId of BAY_AREA_STORE_SOURCE_IDS) {
        browseTasks.push(searchSourceTerms(sourceId, browseTerms, getBayAreaStoreSearchFn(sourceId), {
          maxTerms: 1,
          termDelayMs: 0,
        }));
      }
    }

    if (regionId === "east-coast") {
      browseTasks.push(searchSourceTerms("main-drag", browseTerms, searchMainDrag, {
        maxTerms: 1,
        termDelayMs: 0,
      }));

      browseTasks.push(searchSourceTerms("rogue-music", browseTerms, searchRogueMusic, {
        maxTerms: 1,
        termDelayMs: 0,
      }));

      browseTasks.push(searchSourceTerms("three-wave", browseTerms, searchThreeWave, {
        maxTerms: 1,
        termDelayMs: 0,
      }));

      browseTasks.push(searchSourceTerms("alto-music", browseTerms, searchAltoMusic, {
        maxTerms: 1,
        termDelayMs: 0,
      }));

      browseTasks.push(searchSourceTerms("tone-tweakers", browseTerms, searchToneTweakers, {
        maxTerms: 1,
        termDelayMs: 0,
      }));

      if (isCraigslistLiveEnabled()) {
        browseTasks.push(searchSourceTerms("craigslist-east", browseTerms, searchCraigslistEast, {
          maxTerms: 1,
          termDelayMs: 250,
        }));
      } else {
        browseTasks.push(Promise.resolve(createParkedCraigslistSourceResult("craigslist-east", browseTerms, CRAIGSLIST_EAST_BASE_URL, { maxPrice })));
      }

      for (const sourceId of Object.keys(EAST_COAST_STORE_ASSIST_SOURCES)) {
        browseTasks.push(Promise.resolve(createManualEastCoastStoreSourceResult(sourceId, browseTerms)));
      }
    }

    const browseResults = await Promise.all(browseTasks);
    for (const sourceResult of browseResults) {
      sourceStats.push({
        ...sourceResult.stats,
        categoryIntent,
        searchedTerms: sourceResult.stats.searchedTerms || browseTerms,
      });
      errors.push(...sourceResult.errors);
      collectFilteredListings(sourceResult.listings, listingsById, excludes, maxPrice, {
        includeTerms: browseBrandTerms.length > 0 ? browseBrandFilterTerms : [],
      });
    }
  } else {
    errors.push({
      source: "browse",
      term: "",
      message: `Category browse is not wired for ${regionId} yet.`,
    });
  }

  const listings = [...listingsById.values()].sort(compareListingsBySourceDate);
  await hydrateRakumaThumbnails(listings.filter((listing) => listing.source === "rakuma"));
  const normalizedListings = attachNormalizedListings(listings, {
    regionId,
    currency: regionCurrency,
  });
  const meta = createSearchMeta(startedAt, sourceStats, errors, [], { categoryIntent });
  const nextPageState = getNextBrowsePageState({
    page: browsePage,
    resultCount: deepPaginationHasMore ? YAHOO_AUCTIONS_PAGE_SIZE : 0,
    pageSize: YAHOO_AUCTIONS_PAGE_SIZE,
  });
  const nextCursor = supportsDeepPagination && nextPageState.hasMore
    ? createBrowseCursor({
      regionId,
      categoryIntent,
      page: nextPageState.nextPage,
    })
    : "";

  sendJson(response, 200, {
    listings: normalizedListings,
    meta: {
      ...meta,
      mode: "browse",
      region: regionId,
      pagination: {
        source: supportsDeepPagination ? "yahoo-auctions" : "",
        page: browsePage,
        pageSize: supportsDeepPagination ? YAHOO_AUCTIONS_PAGE_SIZE : 0,
        hasMore: Boolean(nextCursor),
        nextCursor,
      },
    },
  });
}

function getSourceConfig(sourceId) {
  return getRegionConfigs()
    .flatMap((region) => region.sources || [])
    .find((source) => source.id === sourceId);
}

function collectFilteredListings(listings, listingsById, excludes, maxPrice, options = {}) {
  const includeTerms = Array.isArray(options.includeTerms) ? options.includeTerms : [];
  for (const listing of listings) {
    const searchable = normalizeText([
      listing.title,
      listing.condition,
      listing.shop,
      listing.description,
    ].filter(Boolean).join(" "));
    const excluded = excludes.some((exclude) => termMatches(searchable, exclude));
    const included = includeTerms.length === 0 || includeTerms.some((term) => termMatches(searchable, term));
    const tooExpensive = maxPrice > 0 && listing.price > maxPrice;
    const unavailable = isUnavailableListing(listing);

    if (included && !excluded && !tooExpensive && !unavailable) {
      listingsById.set(listing.id, listing);
    }
  }
}

async function handleRakumaImageProxy(url, response) {
  const imageUrl = url.searchParams.get("url") || "";

  if (!isAllowedRakumaImageUrl(imageUrl)) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("Unsupported image URL");
    return;
  }

  const cached = rakumaImageProxyCache.get(imageUrl);
  if (cached && Date.now() - cached.createdAt < RAKUMA_IMAGE_PROXY_CACHE_TTL_MS) {
    sendImage(response, cached);
    return;
  }

  const upstream = await fetch(imageUrl, {
    redirect: "error",
    headers: {
      "user-agent": USER_AGENT,
      "accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
      "referer": RAKUMA_BASE_URL,
    },
  });

  if (!upstream.ok) {
    response.writeHead(upstream.status, { "content-type": "text/plain; charset=utf-8" });
    response.end(`Image request failed with ${upstream.status}`);
    return;
  }

  const image = {
    body: Buffer.from(await upstream.arrayBuffer()),
    contentType: upstream.headers.get("content-type") || "image/jpeg",
    createdAt: Date.now(),
  };
  if (!/^image\/(jpeg|png|gif|webp|avif)(?:;|$)/i.test(image.contentType)) {
    response.writeHead(502); response.end("Unsupported image format"); return;
  }
  rakumaImageProxyCache.set(imageUrl, image);
  sendImage(response, image);
}

async function handleRakumaThumbnail(url, response) {
  const itemUrl = url.searchParams.get("url") || "";

  if (!isAllowedRakumaItemUrl(itemUrl)) {
    sendJson(response, 400, { error: "unsupported_item_url" });
    return;
  }

  sendJson(response, 200, { image: await fetchRakumaThumbnail(itemUrl) });
}

function sendImage(response, image) {
  response.writeHead(200, {
    "content-type": image.contentType,
    "cache-control": "private, max-age=900",
  });
  response.end(image.body);
}

function isAllowedRakumaImageUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname === "img.fril.jp" && !parsed.port && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isAllowedRakumaItemUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname === "item.fril.jp" && !parsed.port && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isUnavailableListing(listing) {
  const status = normalizeText([
    listing.condition,
    listing.availability,
    listing.itemStatus,
  ].filter(Boolean).join(" "));

  return [
    "sold",
    "soldout",
    "sold out",
    "売り切れ",
    "売切れ",
    "売約済",
    "売却済",
    "販売済",
    "成約済",
    "ended",
    "終了",
    "受付終了",
    "closed",
    "wanted",
  ].some((token) => status.includes(normalizeText(token)));
}

function normalizeMode(value, allowedModes, fallback) {
  const normalized = String(value || "").trim().toLowerCase();
  return allowedModes.includes(normalized) ? normalized : fallback;
}

function sanitizeRegionId(regionId) {
  return ["bay-area", "los-angeles", "east-coast", "uk"].includes(regionId) ? regionId : "japan";
}

function getRegionCurrency(regionId) {
  if (regionId === "uk") return "GBP";
  return regionId === "japan" ? "JPY" : "USD";
}

function sanitizeCategoryIntent(value) {
  const normalized = String(value || "").trim();
  return CATEGORY_INTENT_CONFIG[normalized] ? normalized : DEFAULT_CATEGORY_INTENT;
}

function getCategoryIntentLabel(categoryIntent) {
  return CATEGORY_INTENT_CONFIG[categoryIntent]?.label || CATEGORY_INTENT_CONFIG[DEFAULT_CATEGORY_INTENT].label;
}

function getYahooAuctionsBrowseCategoryId(categoryIntent) {
  return CATEGORY_INTENT_CONFIG[sanitizeCategoryIntent(categoryIntent)]?.yahooAuctionsBrowseCategoryId || "";
}

function getYahooAuctionsBrowseCategoryIntents(categoryIntent) {
  return CATEGORY_INTENT_CONFIG[sanitizeCategoryIntent(categoryIntent)]?.yahooAuctionsBrowseCategoryIntents || [];
}

function getYahooAuctionsBrowseTerms(categoryIntent) {
  return CATEGORY_INTENT_CONFIG[sanitizeCategoryIntent(categoryIntent)]?.yahooAuctionsBrowseTerms || [];
}

function getUsBrowseTerms(categoryIntent) {
  const config = CATEGORY_INTENT_CONFIG[sanitizeCategoryIntent(categoryIntent)];
  return config?.usBrowseTerms?.length ? config.usBrowseTerms : [getCategoryIntentLabel(categoryIntent)];
}

function createJapanBrowseSourceTasks(categoryIntent, page) {
  const terms = getJapanBrowseTerms(categoryIntent);
  const sourceSearchers = {
    echigoya: searchEchigoya,
    "five-g": searchFiveG,
    implant4: searchImplant4,
    qsic: searchQsic,
    jimoty: searchJimoty,
    offmall: searchOffmall,
    rakuma: searchRakuma,
    reverb: searchReverb,
    "yahoo-fleamarket": searchYahooFleamarket,
    mercari: searchMercari,
  };

  return getJapanBrowseSourceIds({ page }).map((source) => {
    if (source === "digimart") {
      return Promise.resolve(createManualDigimartSourceResult(terms));
    }
    return searchSourceTerms(
      source,
      terms,
      sourceSearchers[source],
      {
        context: { categoryIntent },
        maxTerms: terms.length,
        termDelayMs: 0,
      },
    );
  });
}

function isUsRegion(regionId) {
  return ["bay-area", "los-angeles", "east-coast"].includes(regionId);
}

function isCraigslistLiveEnabled() {
  return CRAIGSLIST_MODE === "live";
}

function createParkedCraigslistSourceResult(source, terms, baseUrl, options = {}) {
  const manualUrl = createCraigslistManualSearchUrl(baseUrl, terms[0] || "", options);
  return {
    listings: [],
    errors: [],
    stats: {
      source,
      status: "manual",
      searchedTerms: terms.slice(0, 1),
      rawCount: 0,
      message: CRAIGSLIST_PARKED_MESSAGE,
      manualUrl,
    },
  };
}

function createManualGuitarCenterSourceResult(terms, options = {}) {
  const manualUrl = createGuitarCenterManualSearchUrl(terms[0] || "", options);
  return {
    listings: [],
    errors: [],
    stats: {
      source: "guitar-center-used",
      status: "manual",
      searchedTerms: terms.slice(0, 1),
      rawCount: 0,
      message: GUITAR_CENTER_ASSIST_MESSAGE,
      manualUrl,
    },
  };
}

function createManualSweetwaterSourceResult(terms) {
  const manualUrl = createSweetwaterManualSearchUrl(terms[0] || "");
  return {
    listings: [],
    errors: [],
    stats: {
      source: "sweetwater-used",
      status: "manual",
      searchedTerms: terms.slice(0, 1),
      rawCount: 0,
      message: SWEETWATER_ASSIST_MESSAGE,
      manualUrl,
    },
  };
}

function createManualDigimartSourceResult(terms) {
  const manualUrl = createDigimartManualSearchUrl(terms[0] || "");
  return {
    listings: [],
    errors: [],
    stats: {
      source: "digimart",
      status: "manual",
      searchedTerms: terms.slice(0, 1),
      rawCount: 0,
      message: DIGIMART_ASSIST_MESSAGE,
      manualUrl,
    },
  };
}

function getWantedEastCoastStoreSources(sources = [], regionId = "") {
  const sourceIds = Object.keys(EAST_COAST_STORE_ASSIST_SOURCES)
    .filter((sourceId) => !["main-drag", "rogue-music", "three-wave", "alto-music", "tone-tweakers"].includes(sourceId));
  if (sources.length === 0) return regionId === "east-coast" ? sourceIds : [];
  return sourceIds.filter((sourceId) => sources.includes(sourceId));
}

function getWantedBayAreaStoreSources(sources = [], regionId = "") {
  if (sources.length === 0) return regionId === "bay-area" ? BAY_AREA_STORE_SOURCE_IDS : [];
  return BAY_AREA_STORE_SOURCE_IDS.filter((sourceId) => sources.includes(sourceId));
}

function getBayAreaStoreSearchFn(sourceId) {
  return {
    robotspeak: searchRobotSpeak,
    "mission-synths": searchMissionSynths,
    "starving-musician": searchStarvingMusician,
    "bananas-at-large": searchBananasAtLarge,
    "gelb-music": searchGelbMusic,
  }[sourceId];
}

function createManualEastCoastStoreSourceResult(source, terms) {
  return {
    listings: [],
    errors: [],
    stats: {
      source,
      status: "manual",
      searchedTerms: terms.slice(0, 1),
      rawCount: 0,
      message: EAST_COAST_STORE_ASSIST_MESSAGE,
      manualUrl: createEastCoastStoreManualSearchUrl(source, terms[0] || ""),
    },
  };
}

function createPendingSourceResult(source, terms, message) {
  return {
    listings: [],
    errors: [],
    stats: {
      source,
      status: "pending",
      searchedTerms: terms.slice(0, 1),
      rawCount: 0,
      message,
    },
  };
}

function createCraigslistManualSearchUrl(baseUrl, term, options = {}) {
  const url = new URL("/search/msa", baseUrl);
  if (term) url.searchParams.set("query", term);
  url.searchParams.set("sort", "date");
  if (Number(options.maxPrice) > 0) {
    url.searchParams.set("max_price", String(Math.round(Number(options.maxPrice))));
  }
  return url.toString();
}

function createGuitarCenterManualSearchUrl(term, options = {}) {
  const categoryPath = getGuitarCenterUsedCategoryPath(term, options.categoryIntent);
  return new URL(categoryPath, GUITAR_CENTER_BASE_URL).toString();
}

function createSweetwaterManualSearchUrl(term) {
  const url = new URL(SWEETWATER_USED_BASE_URL);
  const query = String(term || "").trim();
  if (query) url.searchParams.set("query", query);
  return url.toString();
}

function createDigimartManualSearchUrl(term) {
  const url = new URL("/search", DIGIMART_BASE_URL);
  const query = String(term || "").trim();
  if (query) url.searchParams.set("keywordAnd", query);
  url.searchParams.set("sortKey", "INITIAL_PUBLIC_DATE_DESC");
  url.searchParams.set("nosoldoutp", "true");
  url.searchParams.set("readCount", "20");
  return url.toString();
}

function createEastCoastStoreManualSearchUrl(source, term) {
  const config = EAST_COAST_STORE_ASSIST_SOURCES[source];
  if (!config) return "";

  const url = new URL(config.searchPath || config.fallbackPath || "/", config.baseUrl);
  const query = String(term || "").trim();
  if (query && config.searchParam) url.searchParams.set(config.searchParam, query);
  return url.toString();
}

function getGuitarCenterUsedCategoryPath(term = "", categoryIntent = "") {
  const value = normalizeText(`${categoryIntent} ${term}`);
  if (/(drum|sampler|mpc|sp-404|tr-|rhythm|リズム|ドラム)/.test(value)) {
    return GUITAR_CENTER_USED_CATEGORIES["drum-machines"];
  }
  if (/(keyboard|midi|controller|piano|keys|鍵盤)/.test(value)) {
    return GUITAR_CENTER_USED_CATEGORIES.keyboards;
  }
  return GUITAR_CENTER_USED_CATEGORIES.synthesizers;
}

async function searchSourceTerms(source, terms, searchFn, options = {}) {
  const listingsById = new Map();
  const errors = [];
  const queryPlan = selectSearchDiscoveryTerms(terms, {
    source,
    maxTerms: options.maxTerms ?? 5,
    maxGeneratedTerms: options.maxGeneratedTerms ?? 1,
  });
  const searchedTerms = queryPlan.terms;
  const termDelayMs = options.termDelayMs ?? 700;

  for (const [index, term] of searchedTerms.entries()) {
    try {
      requestContext.getStore()?.signal?.throwIfAborted();
      const listings = await coalesceConnector(JSON.stringify([source, term, options.context]),
        (signal) => requestContext.run({ signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]) }, () => searchFn(term, options.context || {})),
        requestContext.getStore()?.signal);
      listings.forEach((listing) => {
        const existing = listingsById.get(listing.id);
        const image = existing && isPlaceholderImage(listing.image) && !isPlaceholderImage(existing.image)
          ? existing.image
          : listing.image;

        listingsById.set(listing.id, { ...listing, image });
      });
    } catch (error) {
      if (requestContext.getStore()?.signal?.aborted) throw error;
      errors.push({
        source,
        term,
        message: error instanceof Error ? error.message : "Unknown connector error",
      });
    }

    if (termDelayMs > 0 && index < searchedTerms.length - 1) {
      await wait(termDelayMs);
    }
  }
  sourceRuntimeHealth.set(source, {
    checkedAt: new Date().toISOString(),
    ok: errors.length === 0,
    count: listingsById.size,
    ...(source === "mercari" ? { connector: mercariDiagnostics.snapshot() } : {}),
  });
  return {
    listings: [...listingsById.values()],
    errors,
    stats: {
      source,
      status: errors.length === searchedTerms.length ? "error" : errors.length > 0 ? "partial" : "ok",
      searchedTerms,
      queryPlan: {
        inputTerms: queryPlan.inputTerms,
        generatedTermCount: queryPlan.generatedTermCount,
        selectedVariants: queryPlan.selectedVariants.map(({ term, reason, locale }) => ({
          term,
          reason,
          locale,
        })),
      },
      rawCount: listingsById.size,
    },
  };
}

function createSearchMeta(startedAt, sourceStats, errors, terms, options = {}) {
  const categoryIntent = sanitizeCategoryIntent(options.categoryIntent);
  return {
    searchedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    liveSources: sourceStats.map((item) => item.source),
    sourceStats,
    errors,
    searchedTerms: terms.slice(0, 5),
    categoryIntent,
    categoryLabel: getCategoryIntentLabel(categoryIntent),
  };
}

async function searchDigimart(term) {
  const url = new URL("/search", DIGIMART_BASE_URL);
  url.searchParams.set("keywordAnd", term);
  url.searchParams.set("sortKey", "INITIAL_PUBLIC_DATE_DESC");
  url.searchParams.set("nosoldoutp", "true");
  url.searchParams.set("readCount", "20");

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (!response.ok) {
    throw new Error(`Digimart responded with ${response.status}`);
  }

  return parseDigimart(await response.text());
}

async function searchFiveG(term) {
  const url = new URL("/", FIVE_G_BASE_URL);
  url.searchParams.set("mode", "srh");
  url.searchParams.set("field", "product_name");
  url.searchParams.set("keyword", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (!response.ok) {
    throw new Error(`Five G responded with ${response.status}`);
  }

  return parseFiveG(await decodeResponseBody(response));
}

async function searchEchigoya(term, context = {}) {
  const browseCategoryPath = getEchigoyaBrowseCategoryPath(context.categoryIntent, term);
  const url = new URL(browseCategoryPath || "/view/search", ECHIGOYA_BASE_URL);
  if (!browseCategoryPath) url.searchParams.set("search_keyword", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (!response.ok) {
    throw new Error(`Echigoya responded with ${response.status}`);
  }

  const listings = parseEchigoya(await decodeResponseBody(response));
  return browseCategoryPath
    ? listings
    : listings.filter((listing) => echigoyaListingMatchesTerm(listing, term));
}

function getEchigoyaBrowseCategoryPath(categoryIntent = "", term = "") {
  if (!categoryIntent) return "";
  if (categoryIntent === "all") {
    return /リズム|ドラム/.test(normalizeText(term)) ? "/view/category/ct138" : "/view/category/ct136";
  }
  if (["drum-machines", "samplers", "sequencers", "pro-audio"].includes(categoryIntent)) return "/view/category/ct138";
  if (categoryIntent === "modular") return "/view/category/ct445";
  if (categoryIntent === "effects-pedals") return "/view/category/ct45";
  return "/view/category/ct136";
}

async function searchQsic(term) {
  const categoryPaths = [
    "/?mode=cate&cbid=790912&csid=0&sort=n",
  ];

  const pages = await Promise.all(categoryPaths.map(async (path) => {
    const url = new URL(path, QSIC_BASE_URL);
    return fetchQsicText(url);
  }));

  const listings = pages.flatMap((html) => parseQsic(html));
  const normalizedTerm = normalizeText(term);
  const termTokens = normalizedTerm.split(/\s+/).filter(Boolean);

  const uniqueListings = [...new Map(listings.map((listing) => [listing.id, listing])).values()];

  return uniqueListings.filter((listing) => {
    if (termTokens.length === 0) return true;
    const haystack = normalizeText(`${listing.title} ${listing.description || ""}`);
    return termTokens.every((token) => haystack.includes(token));
  });
}

async function fetchQsicText(url) {
  const response = await fetch(url, {
    headers: { "user-agent": USER_AGENT, "accept-language": "ja,en-US;q=0.9,en;q=0.8" },
  });
  if (!response.ok) throw new Error(`Qsic responded with ${response.status}`);
  return new TextDecoder("euc-jp").decode(await response.arrayBuffer());
}

async function searchImplant4(term) {
  const url = new URL("/search", IMPLANT4_BASE_URL);
  url.searchParams.set("type", "product");
  url.searchParams.set("options[prefix]", "last");
  url.searchParams.set("options[unavailable_products]", "last");
  url.searchParams.set("q", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (!response.ok) {
    throw new Error(`implant4 responded with ${response.status}`);
  }

  return parseImplant4(await response.text());
}

async function searchJimoty(term) {
  const url = new URL("/all/sale-inc", JIMOTY_BASE_URL);
  url.searchParams.set("keyword", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (!response.ok) {
    throw new Error(`Jimoty responded with ${response.status}`);
  }

  return parseJimoty(await decodeResponseBody(response));
}

async function searchMercari(term) {
  const cacheKey = normalizeText(term);
  const cached = mercariCache.get(cacheKey);

  if (cached && Date.now() - cached.createdAt < MERCARI_CACHE_TTL_MS) {
    mercariDiagnostics.recordCacheHit(cached.connectorMode);
    return cloneListings(cached.listings);
  }

  const signal = requestContext.getStore()?.signal || AbortSignal.timeout(45_000);
  const release = await mercariSlots.acquire(signal);
  try {
    let listings;
    let connectorMode;
    if (MERCARI_DIRECT_API_ENABLED) {
      const startedAt = Date.now();
      try {
        const payload = await fetchMercariSearchPayload(term, {
          userAgent: USER_AGENT,
          signal,
          timeoutMs: MERCARI_API_TIMEOUT_MS,
          pageSize: MERCARI_RESULT_LIMIT,
        });
        listings = parseMercariApiPayload(payload);
        connectorMode = "direct-api";
        mercariDiagnostics.recordAttempt({ mode: connectorMode, startedAt, ok: true });
      } catch (error) {
        if (signal.aborted) throw error;
        mercariDiagnostics.recordAttempt({
          mode: "direct-api",
          startedAt,
          ok: false,
          failureType: classifyMercariConnectorFailure(error),
        });
        console.warn(`Mercari direct search failed; using browser fallback: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (!listings) {
      connectorMode = MERCARI_DIRECT_API_ENABLED ? "browser-fallback" : "browser-only";
      const startedAt = Date.now();
      try {
        listings = await searchMercariWithBrowser(term, signal);
        mercariDiagnostics.recordAttempt({ mode: connectorMode, startedAt, ok: true });
      } catch (error) {
        if (!signal.aborted) {
          mercariDiagnostics.recordAttempt({
            mode: connectorMode,
            startedAt,
            ok: false,
            failureType: classifyMercariConnectorFailure(error),
          });
        }
        throw error;
      }
    }

    mercariCache.set(cacheKey, {
      createdAt: Date.now(),
      listings: cloneListings(listings),
      connectorMode,
    });
    pruneMercariCache();
    return listings;
  } finally {
    release();
  }
}

async function searchMercariWithBrowser(term, signal) {
  let page;
  let captureMercariSearchResponse;
  const cancel = () => { void page?.close().catch(() => {}); };

  // Claim the browser before resolving it, so an idle shutdown that is already
  // counting down cannot close it out from under this search.
  mercariBrowserIdle.begin();

  try {
    const browser = await getMercariBrowser();
    page = await browser.newPage({
      userAgent: USER_AGENT,
      locale: "ja-JP",
    });
    let mercariApiResultPromise = null;
    captureMercariSearchResponse = (response) => {
      if (mercariApiResultPromise || !response.url().includes("api.mercari.jp/v2/entities:search")) return;
      mercariApiResultPromise = response.json()
        .then((payload) => ({ ok: response.ok(), status: response.status(), payload }))
        .catch(() => ({ ok: response.ok(), status: response.status(), payload: null }));
    };
    page.on("response", captureMercariSearchResponse);
    signal.addEventListener("abort", cancel, { once: true });
    signal.throwIfAborted();
    page.setDefaultTimeout(MERCARI_CONNECTOR_TIMEOUT_MS);

    const url = new URL("/en/search", MERCARI_BASE_URL);
    url.searchParams.set("keyword", term);
    url.searchParams.set("sort", "created_time");
    url.searchParams.set("order", "desc");
    url.searchParams.set("status", "on_sale");

    await page.goto(url.toString(), {
      waitUntil: "domcontentloaded",
      timeout: MERCARI_CONNECTOR_TIMEOUT_MS,
    });

    let selectorError = null;
    try {
      await page.waitForSelector("a[data-testid='thumbnail-link'][href*='/item/']", {
        timeout: MERCARI_CONNECTOR_TIMEOUT_MS,
      });
    } catch (error) {
      selectorError = error;
    }

    const apiResult = mercariApiResultPromise ? await mercariApiResultPromise : null;
    const apiListings = apiResult?.ok ? parseMercariApiPayload(apiResult.payload) : [];
    const cards = selectorError
      ? []
      : await page.$$eval(
        "a[data-testid='thumbnail-link'][href*='/item/']",
        (links, limit) => links.slice(0, limit).map((link) => {
          const imageNode = link.querySelector("img");
          const itemNode = link.querySelector("[id^='m']");
          const labelNode = link.querySelector("[aria-label^='Image of ']");
          const titleNode = link.querySelector("[data-testid='thumbnail-item-name']");
          const priceNode = link.querySelector("[data-testid='item-tile-price']");

          return {
            href: link.getAttribute("href") || "",
            itemId: itemNode?.id || "",
            image: imageNode?.getAttribute("src") || "",
            alt: imageNode?.getAttribute("alt") || "",
            label: labelNode?.getAttribute("aria-label") || "",
            title: titleNode?.textContent || "",
            priceText: priceNode?.textContent || "",
            text: link.textContent || "",
          };
        }),
        MERCARI_RESULT_LIMIT,
      );

    const domListings = parseMercari(cards);
    const listings = [...new Map(
      [...domListings, ...apiListings].map((listing) => [listing.id, listing]),
    ).values()];
    if (listings.length === 0) {
      const loadState = await page.evaluate(() => ({
        title: document.title || "",
        bodyText: document.body?.innerText?.slice(0, 4000) || "",
      })).catch(() => ({ title: "", bodyText: "" }));
      const failure = classifyMercariLoadFailure(loadState);
      if (failure === "security_verification") {
        throw new Error("Mercari blocked automated search with a security verification page.");
      }
      if (apiResult && !apiResult.ok) {
        throw new Error(`Mercari search API responded with ${apiResult.status}.`);
      }
      if (failure === "empty" && Array.isArray(apiResult?.payload?.items)) return [];
      if (selectorError) {
        throw new Error(`Mercari listings did not load within ${MERCARI_CONNECTOR_TIMEOUT_MS}ms.`, {
          cause: selectorError,
        });
      }
      throw new Error("Mercari returned listing cards that Brrtz could not parse.");
    }
    return listings;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (page && captureMercariSearchResponse) page.off("response", captureMercariSearchResponse);
    if (page) await page.close().catch(() => {});
    mercariBrowserIdle.end();
  }
}

function classifyMercariLoadFailure({ title = "", bodyText = "" } = {}) {
  const text = normalizeText(`${title}\n${bodyText}`);
  if (/(security verification|セキュリティ検証|cloudflare|しばらくお待ちください)/i.test(text)) {
    return "security_verification";
  }
  if (/(no items found|no results found|検索条件に一致する商品が見つかりません|商品が見つかりません)/i.test(text)) {
    return "empty";
  }
  return "timeout";
}

async function getMercariBrowser() {
  if (!mercariBrowserPromise) {
    mercariBrowserPromise = import("playwright")
      .then(({ chromium }) => chromium.launch(getPlaywrightLaunchOptions()))
      .catch((error) => {
        mercariBrowserPromise = undefined;
        throw error;
      });
  }

  return mercariBrowserPromise;
}

function getPlaywrightLaunchOptions() {
  const options = { headless: true };
  if (existsSync(PLAYWRIGHT_SYSTEM_CHROME)) {
    options.executablePath = PLAYWRIGHT_SYSTEM_CHROME;
    options.args = ["--no-sandbox"];
  }
  return options;
}

async function closeMercariBrowser() {
  mercariBrowserIdle.cancel();
  if (!mercariBrowserPromise) return;

  try {
    const browser = await mercariBrowserPromise;
    await browser.close();
  } finally {
    mercariBrowserPromise = undefined;
  }
}

async function searchOffmall(term) {
  const url = new URL("/search/", OFFMALL_BASE_URL);
  url.searchParams.set("q", term);
  url.searchParams.set("s", "1");
  url.searchParams.set("pl", "30");

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  const html = await response.text();

  if (!response.ok && response.status !== 404) {
    throw new Error(`OFFMALL responded with ${response.status}`);
  }

  return parseOffmall(html);
}

async function searchRakuma(term) {
  const url = new URL(`/search/${encodeURIComponent(term)}`, RAKUMA_BASE_URL);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (response.status === 404) {
    return [];
  }

  if (!response.ok) {
    throw new Error(`Rakuma responded with ${response.status}`);
  }

  return parseRakuma(await response.text());
}

async function searchReverb(term) {
  return searchReverbListings(term, {
    sourceId: "reverb",
    countryFilter: "country:jp",
    displayCurrency: "JPY",
    acceptLanguage: "ja,en-US;q=0.9,en;q=0.8",
  });
}

async function searchReverbUs(term) {
  return searchReverbListings(term, {
    sourceId: "reverb-us",
    countryFilter: "country:us",
    displayCurrency: "USD",
    acceptLanguage: "en-US,en;q=0.9",
    region: "bay-area",
    currency: "USD",
  });
}

async function searchReverbUk(term) {
  return searchReverbListings(term, {
    sourceId: "reverb-uk",
    countryFilter: "country:gb",
    displayCurrency: "GBP",
    acceptLanguage: "en-GB,en;q=0.9",
    region: "uk",
    currency: "GBP",
  });
}

async function searchEbayUs(term) {
  return searchEbayMarketplace(term, {
    sourceId: "ebay-us",
    marketplaceId: EBAY_MARKETPLACE_ID,
    itemLocationCountry: "US",
    acceptLanguage: "en-US,en;q=0.9",
    baseUrl: "https://www.ebay.com",
    region: "bay-area",
    currency: "USD",
  });
}

async function searchEbayUk(term) {
  return searchEbayMarketplace(term, {
    sourceId: "ebay-uk",
    marketplaceId: "EBAY_GB",
    itemLocationCountry: "GB",
    acceptLanguage: "en-GB,en;q=0.9",
    baseUrl: "https://www.ebay.co.uk",
    region: "uk",
    currency: "GBP",
  });
}

async function searchEbayMarketplace(term, options = {}) {
  if (!hasEbayCredentials()) {
    throw new Error("eBay API credentials are not configured. Add EBAY_CLIENT_ID and EBAY_CLIENT_SECRET.");
  }

  const token = await getEbayAccessToken();
  const url = new URL("/buy/browse/v1/item_summary/search", EBAY_API_BASE_URL);
  url.searchParams.set("q", term);
  url.searchParams.set("limit", String(EBAY_RESULT_LIMIT));
  url.searchParams.set("sort", "newlyListed");
  if (EBAY_CATEGORY_IDS.length) {
    url.searchParams.set("category_ids", EBAY_CATEGORY_IDS.join(","));
  }
  url.searchParams.set("filter", [
    "buyingOptions:{FIXED_PRICE|AUCTION}",
    `itemLocationCountry:${options.itemLocationCountry || "US"}`,
  ].join(","));

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "authorization": `Bearer ${token}`,
      "accept": "application/json",
      "accept-language": options.acceptLanguage || "en-US,en;q=0.9",
      "x-ebay-c-marketplace-id": options.marketplaceId || EBAY_MARKETPLACE_ID,
    },
  });

  if (!response.ok) {
    const message = await response.text().catch(() => "");
    throw new Error(`eBay responded with ${response.status}${message ? `: ${message.slice(0, 180)}` : ""}`);
  }

  return parseEbayBrowse(await response.json(), options);
}

async function searchRobotSpeak(term) {
  return searchShopifySuggestStore(term, "robotspeak");
}

async function searchMissionSynths(term) {
  return searchShopifySuggestStore(term, "mission-synths");
}

async function searchBananasAtLarge(term) {
  return searchShopifySuggestStore(term, "bananas-at-large");
}

async function searchShopifySuggestStore(term, sourceId) {
  const config = BAY_AREA_SHOPIFY_SOURCES[sourceId];
  if (!config) return [];

  const url = new URL("/search/suggest.json", config.baseUrl);
  url.searchParams.set("q", term);
  url.searchParams.set("resources[type]", "product");
  url.searchParams.set("resources[limit]", "30");

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "application/json,text/javascript,*/*",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) throw new Error(`${config.shop} responded with ${response.status}`);
  return parseShopifySuggestProducts(await response.json(), {
    ...config,
    sourceId,
    region: "bay-area",
    categoryPath: ["Bay Area Shops"],
  }, term);
}

async function searchStarvingMusician(term) {
  const url = new URL("/search", STARVING_MUSICIAN_BASE_URL);
  url.searchParams.set("q", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) throw new Error(`Starving Musician responded with ${response.status}`);
  return parseStarvingMusician(await response.text(), term);
}

async function searchGelbMusic(term) {
  const url = new URL("/search.php", GELB_MUSIC_BASE_URL);
  url.searchParams.set("search_query", term);
  url.searchParams.set("section", "product");

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) throw new Error(`Gelb Music responded with ${response.status}`);
  return parseGelbMusic(await response.text(), term);
}

async function searchMainDrag(term) {
  const url = new URL("/search", MAIN_DRAG_BASE_URL);
  url.searchParams.set("q", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) {
    throw new Error(`Main Drag responded with ${response.status}`);
  }

  return parseMainDrag(await response.text());
}

async function searchRogueMusic(term) {
  const searches = getRogueMusicSearches(term);
  const listingsById = new Map();

  for (const [index, search] of searches.entries()) {
    const html = await fetchRogueMusicSearch(search);
    parseRogueMusic(html, search).forEach((listing) => listingsById.set(listing.id, listing));
    if (index < searches.length - 1) await wait(250);
  }

  const listings = [...listingsById.values()];
  return isGenericRogueMusicTerm(term)
    ? listings
    : listings.filter((listing) => rogueListingMatchesTerm(listing, term));
}

async function fetchRogueMusicSearch(search) {
  const response = await fetch(new URL("/golink5.php", ROGUE_MUSIC_BASE_URL), {
    method: "POST",
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
      "content-type": "application/x-www-form-urlencoded",
      "referer": ROGUE_MUSIC_BASE_URL,
    },
    body: new URLSearchParams({
      d: search.d,
      v: search.v,
    }),
  });

  if (!response.ok) {
    throw new Error(`Rogue Music responded with ${response.status}`);
  }

  return response.text();
}

async function searchThreeWave(term) {
  const url = new URL("/search.php", "https://threewavemusic.com");
  url.searchParams.set("search_query", term);
  url.searchParams.set("section", "product");

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) throw new Error(`Three Wave responded with ${response.status}`);
  return parseThreeWave(await response.text());
}

async function searchAltoMusic(term) {
  const url = new URL("/search", "https://www.altomusic.com");
  url.searchParams.set("q", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) throw new Error(`Alto Music responded with ${response.status}`);
  return hydrateShopifySearchListings(parseShopifySearchCards(await response.text(), {
    sourceId: "alto-music",
    baseUrl: "https://www.altomusic.com",
    shop: "Alto Music",
    priceMode: "alto-localized",
    conditionFallback: "Listed",
  }), {
    baseUrl: "https://www.altomusic.com",
    priceMode: "alto-localized",
    limit: 18,
  });
}

async function searchToneTweakers(term) {
  const url = new URL("/search", "https://tonetweakers.com");
  url.searchParams.set("q", term);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) throw new Error(`Tone Tweakers responded with ${response.status}`);
  return hydrateShopifySearchListings(parseToneTweakersSearch(await response.text()), {
    baseUrl: "https://tonetweakers.com",
    priceMode: "standard-cents",
    limit: 24,
  });
}

async function getEbayAccessToken() {
  const now = Date.now();
  if (ebayTokenCache?.token && ebayTokenCache.expiresAt > now + 60_000) {
    return ebayTokenCache.token;
  }

  const credentials = Buffer.from(`${EBAY_CLIENT_ID}:${EBAY_CLIENT_SECRET}`).toString("base64");
  const response = await fetch(`${EBAY_API_BASE_URL}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "user-agent": USER_AGENT,
      "authorization": `Basic ${credentials}`,
      "content-type": "application/x-www-form-urlencoded",
      "accept": "application/json",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "https://api.ebay.com/oauth/api_scope",
    }),
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`eBay auth responded with ${response.status}`);
  }

  const payload = await response.json();
  const token = String(payload.access_token || "");
  if (!token) throw new Error("eBay auth did not return an access token.");

  ebayTokenCache = {
    token,
    expiresAt: now + Math.max(60, Number(payload.expires_in || 0) - 120) * 1000,
  };

  return token;
}

async function searchReverbListings(term, options = {}) {
  if (Date.now() < reverbRetryAt) throw new Error("Reverb API is temporarily unavailable. Use the original-source search link.");
  const url = new URL("/api/listings", REVERB_API_BASE_URL);
  url.searchParams.set("query", [options.countryFilter, term].filter(Boolean).join(" "));
  url.searchParams.set("per_page", String(REVERB_RESULT_LIMIT));
  url.searchParams.set("display_currency", options.displayCurrency || "JPY");
  url.searchParams.set("sort", "published_at|desc");

  const response = await fetchReverbListingsResponse(url, {
    "user-agent": USER_AGENT,
    "accept": "application/hal+json",
    "accept-version": "3.0",
    ...(REVERB_API_TOKEN ? { authorization: `Bearer ${REVERB_API_TOKEN}` } : {}),
    "accept-language": options.acceptLanguage || "ja,en-US;q=0.9,en;q=0.8",
  }, {
    fetchImpl: fetch,
    preferIpv6: REVERB_IPV6_ENABLED,
    signal: requestContext.getStore()?.signal,
  });

  if (!response.ok) {
    if ([401, 403, 429, 500, 502, 503, 504].includes(response.status)) reverbRetryAt = Date.now() + 300_000;
    throw new Error(`Reverb responded with ${response.status}`);
  }

  return parseReverb(await response.json(), {
    sourceId: options.sourceId || "reverb",
    region: options.region || "japan",
    currency: options.currency || options.displayCurrency || "JPY",
  });
}

async function searchCraigslistSfbay(term) {
  return searchCraigslistRegion(term, {
    sourceId: "craigslist-sfbay",
    baseUrl: CRAIGSLIST_SFBAY_BASE_URL,
    label: "Craigslist SF Bay",
  });
}

async function searchCraigslistLa(term) {
  return searchCraigslistRegion(term, {
    sourceId: "craigslist-la",
    baseUrl: CRAIGSLIST_LA_BASE_URL,
    label: "Craigslist LA",
  });
}

async function searchCraigslistEast(term) {
  const listingsById = new Map();

  for (const [index, target] of CRAIGSLIST_EAST_REGION_TARGETS.entries()) {
    const listings = await searchCraigslistRegion(term, target);
    listings.forEach((listing) => listingsById.set(listing.id, listing));
    if (index < CRAIGSLIST_EAST_REGION_TARGETS.length - 1) await wait(250);
  }

  return [...listingsById.values()];
}

async function searchCraigslistRegion(term, options) {
  const url = new URL("/search/msa", options.baseUrl);
  url.searchParams.set("query", term);
  url.searchParams.set("sort", "date");

  const response = await fetchCraigslistUrl(url, options, { allowError: true });
  const usedReaderFallback = !response.ok;
  const listings = usedReaderFallback
    ? parseCraigslistMarkdown(await fetchCraigslistMarkdown(url, options), options)
    : parseCraigslistRegion(await response.text(), options);
  return verifyCraigslistSearchMatches(listings, term, {
    ...options,
    skipDetailVerification: usedReaderFallback,
  });
}

async function verifyCraigslistSearchMatches(listings, term, options) {
  const verifiedListingsByIndex = new Map();
  const detailCandidates = [];

  for (const [index, listing] of listings.entries()) {
    if (craigslistListingMatchesTerm(listing, term)) {
      verifiedListingsByIndex.set(index, { ...listing, searchContextVerified: true });
      continue;
    }

    if (options.skipDetailVerification) continue;
    if (!listing.url) continue;
    detailCandidates.push({ index, listing });
  }

  const limitedCandidates = detailCandidates.slice(0, options.detailVerifyLimit ?? CRAIGSLIST_DETAIL_VERIFY_LIMIT);
  const detailMatches = await mapWithConcurrency(
    limitedCandidates,
    options.detailVerifyConcurrency ?? CRAIGSLIST_DETAIL_VERIFY_CONCURRENCY,
    async ({ index, listing }) => {
      try {
        const detail = await fetchCraigslistListingSearchText(listing.url, options);
        if (craigslistListingMatchesTerm(listing, term, detail)) {
          return { index, listing: { ...listing, searchContextVerified: true } };
        }
      } catch {
        // If a detail page cannot be checked, keep Craigslist search strict instead of broad.
      }

      return null;
    },
  );

  for (const result of detailMatches) {
    if (result) verifiedListingsByIndex.set(result.index, result.listing);
  }

  return [...verifiedListingsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, listing]) => listing);
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, items.length));

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;

      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }));

  return results;
}

async function fetchCraigslistListingSearchText(url, options) {
  const response = await fetchCraigslistUrl(url, options, { allowError: true });

  if (!response.ok) {
    try {
      const markdown = await fetchCraigslistMarkdown(url, options);
      return {
        bodyText: cleanText(markdown),
        bodyLines: markdown.split(/\n+/).map((line) => cleanMarkdownText(line)).filter(Boolean),
        metaText: "",
      };
    } catch {
      return "";
    }
  }

  const html = await response.text();
  const bodyHtml = matchOne(html, /<section[^>]+id="postingbody"[^>]*>([\s\S]*?)<\/section>/i);
  const bodyLines = craigslistBodyLines(bodyHtml);
  const metaText = [
    matchOne(html, /<meta[^>]+name="description"[^>]+content="([^"]+)"/i),
    matchOne(html, /<meta[^>]+property="og:description"[^>]+content="([^"]+)"/i),
  ].map(cleanText).filter(Boolean).join(" ");

  return {
    bodyText: cleanText(bodyHtml),
    bodyLines,
    metaText,
  };
}

async function fetchCraigslistUrl(url, options, fetchOptions = {}) {
  const requestUrl = url instanceof URL ? url : new URL(url);
  const headers = {
    "user-agent": CRAIGSLIST_USER_AGENT,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "cache-control": "no-cache",
    "referer": options.baseUrl || CRAIGSLIST_SFBAY_BASE_URL,
  };

  let response = await fetch(requestUrl, { headers });
  if ([403, 429, 503].includes(response.status)) {
    await wait(650);
    response = await fetch(requestUrl, { headers });
  }

  if (!fetchOptions.allowError && !response.ok) {
    throw new Error(`${options.label} responded with ${response.status}`);
  }

  return response;
}

async function fetchCraigslistMarkdown(url, options) {
  const requestUrl = url instanceof URL ? url : new URL(url);
  const readerUrl = `${JINA_READER_BASE_URL}${requestUrl.toString()}`;
  const response = await fetch(readerUrl, {
    headers: {
      "user-agent": USER_AGENT,
      "accept": "text/plain, text/markdown, */*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
    },
  });

  if (!response.ok) {
    throw new Error(`${options.label} reader responded with ${response.status}`);
  }

  return response.text();
}

function craigslistListingMatchesTerm(listing, term, detail = null) {
  const termVariants = createSourceSearchTermVariants(term);
  const titleSearchable = normalizeText([
    listing.title,
    listing.shop,
  ].filter(Boolean).join(" "));

  if (termVariants.some((variant) => termMatches(titleSearchable, variant))) {
    return true;
  }

  if (!detail) return false;

  return termVariants.some((variant) => craigslistDetailHasProductMatch(detail, variant));
}

function craigslistBodyLines(bodyHtml) {
  return String(bodyHtml || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|section|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line && !/^qr code link to this post$/i.test(line));
}

function craigslistDetailHasProductMatch(detail, term) {
  const lines = Array.isArray(detail.bodyLines) ? detail.bodyLines : [];
  return lines.some((line) => craigslistBodyLineHasProductMatch(line, term));
}

function craigslistBodyLineHasProductMatch(line, term) {
  const searchableLine = normalizeText(line);
  if (!termMatches(searchableLine, term)) return false;

  const spamContext = [
    "used these with",
    "used with",
    "suitable for",
    "keyword",
    "keywords",
    "tags:",
  ].some((token) => searchableLine.includes(token));
  if (spamContext) return false;

  if (isUnavailableLine(searchableLine)) return false;

  const commaCount = (line.match(/,/g) || []).length;
  if (commaCount >= 4) return false;
  if (commaCount > 0 && (searchableLine.includes(" like ") || searchableLine.includes("-like"))) return false;

  const looksLikeLineItem = /^[*\-•・]/.test(line)
    || /(?:^|\s)(?:\$|¥|￥)\s?[\d,]+/.test(line)
    || line.length <= 140;

  return looksLikeLineItem;
}

function isUnavailableLine(searchableLine) {
  return [
    "sold",
    "$old",
    "soldout",
    "sold out",
    "売り切れ",
    "売切れ",
    "売約済",
    "売却済",
    "販売済",
    "成約済",
  ].some((token) => searchableLine.includes(normalizeText(token)));
}

async function searchYahooAuctions(term, options = {}) {
  const listingsById = new Map();
  const categorySweeps = getYahooAuctionsCategorySweeps(term, options.categoryIntent);
  let hasMore = false;

  for (const categoryId of categorySweeps) {
    const html = await fetchYahooAuctionsSearch(term, categoryId, { page: options.page });
    const listings = parseYahooAuctions(html);
    hasMore = hasMore || listings.length >= YAHOO_AUCTIONS_PAGE_SIZE;
    listings.forEach((listing) => listingsById.set(listing.id, listing));

    if (categoryId !== categorySweeps.at(-1)) {
      await wait(400);
    }
  }

  const listings = [...listingsById.values()];
  return options.includePagination ? { listings, hasMore } : listings;
}

async function browseYahooAuctionsCategory(categoryIntent = DEFAULT_CATEGORY_INTENT, options = {}) {
  const categoryId = getYahooAuctionsBrowseCategoryId(categoryIntent);
  if (!categoryId) {
    return options.includePagination ? { listings: [], hasMore: false } : [];
  }

  const html = await fetchYahooAuctionsSearch("", categoryId, { page: options.page });
  const parsedListings = parseYahooAuctions(html);
  const listings = parsedListings.map((listing) => ({
    ...listing,
    categoryIntent: sanitizeCategoryIntent(categoryIntent),
  }));
  return options.includePagination
    ? { listings, hasMore: parsedListings.length >= YAHOO_AUCTIONS_PAGE_SIZE }
    : listings;
}

async function browseYahooAuctionsCategoryTerms(categoryIntent = DEFAULT_CATEGORY_INTENT, options = {}) {
  const listingsById = new Map();
  const browseTerms = getYahooAuctionsBrowseTerms(categoryIntent);
  let hasMore = false;

  for (const [index, term] of browseTerms.entries()) {
    const pageResult = await searchYahooAuctions(term, {
      categoryIntent,
      page: options.page,
      includePagination: true,
    });
    hasMore = hasMore || pageResult.hasMore;
    pageResult.listings.forEach((listing) => listingsById.set(listing.id, {
      ...listing,
      categoryIntent: sanitizeCategoryIntent(categoryIntent),
    }));

    if (index < browseTerms.length - 1) {
      await wait(400);
    }
  }

  const listings = [...listingsById.values()];
  return options.includePagination ? { listings, hasMore } : listings;
}

async function searchYahooFleamarket(term) {
  const url = new URL(`/search/${encodeURIComponent(term)}`, YAHOO_FLEAMARKET_BASE_URL);

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (response.status === 404) {
    return [];
  }

  if (!response.ok) {
    throw new Error(`Yahoo Fleamarket responded with ${response.status}`);
  }

  return parseYahooFleamarket(await response.text());
}

function getYahooAuctionsCategorySweeps(term, categoryIntent = DEFAULT_CATEGORY_INTENT) {
  const normalized = normalizeText(term);
  const intentConfig = CATEGORY_INTENT_CONFIG[sanitizeCategoryIntent(categoryIntent)];
  const defaultCategorySweeps = intentConfig?.yahooAuctionsCategorySweeps || YAHOO_AUCTIONS_DEFAULT_CATEGORY_SWEEPS;
  const shouldSearchRhythmCategory = YAHOO_AUCTIONS_RHYTHM_TERMS.some((item) => normalized.includes(normalizeText(item)));
  const categorySweeps = shouldSearchRhythmCategory
    ? [...defaultCategorySweeps, YAHOO_AUCTIONS_RHYTHM_CATEGORY]
    : defaultCategorySweeps;

  return [...new Set(categorySweeps)];
}

async function fetchYahooAuctionsSearch(term, categoryId = "", options = {}) {
  const url = new URL("/search/search", YAHOO_AUCTIONS_BASE_URL);
  if (term) {
    url.searchParams.set("p", term);
    url.searchParams.set("va", term);
  }
  url.searchParams.set("exflg", "1");
  if (categoryId) url.searchParams.set("auccat", categoryId);
  url.searchParams.set("b", String(getBrowsePageStart(options.page, YAHOO_AUCTIONS_PAGE_SIZE)));
  url.searchParams.set("n", String(YAHOO_AUCTIONS_PAGE_SIZE));
  url.searchParams.set("s1", "new");
  url.searchParams.set("o1", "d");

  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-language": "ja,en-US;q=0.9,en;q=0.8",
    },
  });

  if (response.status === 404) {
    return "";
  }

  if (!response.ok) {
    throw new Error(`Yahoo Auctions responded with ${response.status}`);
  }

  return response.text();
}

function parseDigimart(html) {
  const blocks = html.match(/<div class="itemSearchBlock itemSearchListItem[\s\S]*?<!-- \/.itemSearchBlock --><\/div>/g) || [];

  return blocks.map((block) => {
    const rawId = matchOne(block, /data-instrument-cd="([^"]+)"/);
    const href = matchOne(block, /<p class="ttl"><a href="([^"]+)">/);
    const title = cleanText(matchOne(block, /<p class="ttl"><a href="[^"]+">([\s\S]*?)<\/a><\/p>/));
    const image = normalizeUrl(matchOne(block, /<div class="pic">[\s\S]*?<img src="([^"]+)"/));
    const price = Number(cleanText(matchOne(block, /<p class="price">([\s\S]*?)<\/p>/)).replace(/[^\d]/g, ""));
    const registeredDate = matchOne(block, /登録：(\d{4}\/\d{2}\/\d{2})/);
    const condition = cleanText(matchOne(block, /状態：<span class="tooltip">([\s\S]*?)<\/span>/)) || "Listed";
    const shop = cleanText(matchOne(block, /<p class="itemShopInfo"><a href="[^"]+">([\s\S]*?)<\/a><\/p>/));

    return {
      id: `digimart-${rawId}`,
      source: "digimart",
      region: "japan",
      currency: "JPY",
      title,
      price,
      condition,
      shop,
      listedAt: normalizeSourceListedAt(
        registeredDate ? `${registeredDate.replaceAll("/", "-")}T00:00:00+09:00` : "",
      ),
      url: normalizeUrl(href),
      image,
    };
  }).filter((listing) => listing.id !== "digimart-" && listing.title && listing.url);
}

function parseFiveG(html) {
  const searchResultList = matchOne(html, /<ul class="product-list productlist-list row">([\s\S]*?)<\/ul>/) || "";
  const blocks = searchResultList.match(/<li class="product-list__unit productlist-list__unit[\s\S]*?<\/li>/g) || [];
  const listedAt = "";

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"[^>]+class="product-list__link"/i)
      || readAttributeFromPattern(block, /<a[^>]+class="product-list__link"[^>]+href="([^"]+)"/i);
    const url = normalizeRelativeUrl(href, FIVE_G_BASE_URL);
    const rawId = url.match(/[?&]pid=(\d+)/)?.[1] || href;
    const title = cleanText(matchOne(block, /<a[^>]+class="product-list__name[^"]*"[^>]*>([\s\S]*?)<\/a>/i));
    const description = cleanText(matchOne(block, /<p class="product-list__expl[^"]*"[^>]*>([\s\S]*?)<\/p>/i));
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i), FIVE_G_BASE_URL);
    const price = parseYenPrice(matchOne(block, /<span class="product-list__price[^"]*"[^>]*>([\s\S]*?)<\/span>/i));
    const condition = title.includes("中古") || description.includes("中古") ? "Used" : "Listed";

    return {
      id: `five-g-${rawId}`,
      source: "five-g",
      title,
      price,
      condition,
      shop: "Five G",
      listedAt,
      url,
      image,
    };
  }).filter((listing) => listing.id !== "five-g-" && listing.title && listing.url && listing.price > 0);
}

function echigoyaListingMatchesTerm(listing, term) {
  const normalizeMatchText = (value) => normalizeText(value)
    .replace(/[‐‑‒–—―_\/]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const titleTokens = normalizeMatchText(listing?.title || "").split(" ").filter(Boolean);
  const tokens = normalizeMatchText(term).split(" ").filter(Boolean);
  return tokens.length === 0 || tokens.every((token) => titleTokens.some((titleToken) => (
    titleToken === token
    || titleToken.endsWith(token)
    || (token.length >= 5 && titleToken.startsWith(token))
  )));
}

function parseEchigoya(html) {
  const itemList = matchOne(html, /<ul class="item-list">([\s\S]*?)<\/ul>/i) || "";
  const blocks = splitHtmlBlocks(itemList, /<li>/g);

  return blocks.map((block) => {
    if (/<p class="item-soldout">\s*SOLD OUT\s*<\/p>/i.test(block)) return null;

    const href = readAttributeFromPattern(block, /<p class="item-name">\s*<a[^>]+href="([^"]+)"/i)
      || readAttributeFromPattern(block, /<a[^>]+href="([^"]*\/view\/item\/[^"]+)"/i);
    const url = normalizeRelativeUrl(href, ECHIGOYA_BASE_URL);
    const rawId = url.match(/\/view\/item\/([^/?#]+)/)?.[1] || href;
    const title = cleanText(matchOne(block, /<p class="item-name">\s*<a[^>]*>([\s\S]*?)<\/a>\s*<\/p>/i));
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<div class="item-list-image">[\s\S]*?<img[^>]+src="([^"]+)"/i), ECHIGOYA_BASE_URL);
    const price = parseYenPrice(matchOne(block, /<p class="price">([\s\S]*?)<\/p>/i));
    const category = cleanText(matchOne(block, /<p class="item-category">([\s\S]*?)<\/p>/i));

    return {
      id: `echigoya-${rawId}`,
      source: "echigoya",
      region: "japan",
      currency: "JPY",
      title,
      price,
      condition: category.includes("中古") ? "Used" : "Listed",
      shop: "Echigoya Music",
      listedAt: "",
      url,
      image,
    };
  }).filter((listing) => listing && listing.id !== "echigoya-" && listing.title && listing.url && listing.price > 0);
}

function parseQsic(html) {
  const blocks = html.match(/<li class="c-item-list__item">[\s\S]*?<\/li>/g) || [];
  const listedAt = "";

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"/i);
    const url = normalizeRelativeUrl(href, QSIC_BASE_URL);
    const rawId = url.match(/[?&]pid=(\d+)/)?.[1] || href;
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i), QSIC_BASE_URL);
    const title = cleanText(matchOne(block, /<span[^>]*style="font-weight:\s*600;"[^>]*>([\s\S]*?)<\/span>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const titleBlocks = [...block.matchAll(/<div class="c-item-list__ttl">([\s\S]*?)<\/div>/g)];
    const description = cleanText(titleBlocks.slice(1).map((match) => match[1]).join(" "));
    const price = parseYenPrice(matchOne(block, /<div class="c-item-list__price">([\s\S]*?)<\/div>/i));

    return {
      id: `qsic-${rawId}`,
      source: "qsic",
      region: "japan",
      currency: "JPY",
      title,
      description,
      price,
      condition: title.includes("中古") || description.includes("中古") ? "Used" : "Listed",
      shop: "Qsic",
      listedAt,
      url,
      image,
    };
  }).filter((listing) => listing.id !== "qsic-" && listing.title && listing.url && listing.price > 0);
}

function parseImplant4(html) {
  const collectionStart = html.indexOf('<div class="product-list product-list--collection">');
  const collectionHtml = collectionStart >= 0 ? html.slice(collectionStart) : html;
  const blocks = splitHtmlBlocks(collectionHtml, /<div class="product-item product-item--vertical\b/g);
  const listedAt = "";

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"[^>]+class="product-item__title/i)
      || readAttributeFromPattern(block, /<a[^>]+class="product-item__title[^"]*"[^>]+href="([^"]+)"/i)
      || readAttributeFromPattern(block, /data-product-url="([^"]+)"/i);
    const url = normalizeRelativeUrl(href, IMPLANT4_BASE_URL);
    const rawId = url.match(/\/products\/([^/?#]+)/)?.[1] || readAttributeFromPattern(block, /data-product-url="\/products\/([^"?]+)[^"]*"/i) || href;
    const title = cleanText(matchOne(block, /<a[^>]+class="product-item__title[^"]*"[^>]*>([\s\S]*?)<\/a>/i));
    const vendor = cleanText(matchOne(block, /<a[^>]+class="product-item__vendor[^"]*"[^>]*>([\s\S]*?)<\/a>/i));
    const image = normalizeRelativeUrl(
      normalizeShopifyImage(
        readAttributeFromPattern(block, /<img[^>]+class="product-item__primary-image[^"]*"[^>]+data-src="([^"]+)"/i)
          || readAttributeFromPattern(block, /<img[^>]+data-src="([^"]+)"[^>]+class="product-item__primary-image/i)
          || readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i),
      ),
      IMPLANT4_BASE_URL,
    );
    const priceList = matchOne(block, /<div class="product-item__price-list price-list">([\s\S]*?)<\/div>/i);
    const price = parseYenPrice(priceList);
    const inventory = cleanText(matchOne(block, /<span class="product-item__inventory[^"]*"[^>]*>([\s\S]*?)<\/span>/i)) || "Listed";

    return {
      id: `implant4-${rawId}`,
      source: "implant4",
      title,
      price,
      condition: inventory,
      shop: vendor ? `implant4 · ${vendor}` : "implant4",
      listedAt,
      url,
      image,
    };
  }).filter((listing) => listing.id !== "implant4-" && listing.title && listing.url && listing.price > 0);
}

function parseJimoty(html) {
  const blocks = splitHtmlBlocks(html, /<li class='p-articles-list-item'>/g);

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<a[^>]+class="p-item-image-link"[^>]+href="([^"]+)"/i)
      || readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"[^>]*>[\s\S]*?<\/a>/i);
    const url = normalizeRelativeUrl(href, JIMOTY_BASE_URL);
    const rawId = url.match(/\/article-([^/?#]+)/)?.[1] || href;
    const title = cleanText(matchOne(block, /<div class='p-item-title'>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const price = parseYenPrice(matchOne(block, /<div class='p-item-most-important'>[\s\S]*?<b>([\s\S]*?)<\/b>/i));
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+class="p-item-image"[^>]+src="([^"]+)"/i), JIMOTY_BASE_URL);
    const closeLabel = cleanText(matchOne(block, /<div class='p-item-close-text'>[\s\S]*?([\s\S]*?)<\/div>/i));
    const area = cleanText(matchOne(block, /<div class='p-item-secondary-important'>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i));
    const category = cleanText(matchOne(block, /<a href="\/all\/sale-inc\/g-[^"]+">([\s\S]*?)<\/a>/i));
    const createdAt = cleanText(matchOne(block, /<div class='u-color-gray'>[\s\S]*?作成(\d{1,2}月\d{1,2}日)[\s\S]*?<\/div>/i));

    return {
      id: `jimoty-${rawId}`,
      source: "jimoty",
      title,
      price,
      condition: closeLabel || "Listed",
      shop: ["Jimoty", area, category].filter(Boolean).join(" · "),
      listedAt: normalizeSourceListedAt(parseJapaneseMonthDay(createdAt)),
      url,
      image,
      categoryPath: category ? [category] : [],
    };
  }).filter((listing) => listing.id !== "jimoty-" && listing.title && listing.url);
}

function parseOffmall(html) {
  const blocks = html.match(/<div class="itemcolmn_item[\s\S]*?<button class="item-fav-button[\s\S]*?<\/button>\s*<\/div>/g) || [];

  return blocks.map((block) => {
    const href = matchOne(block, /<a href="([^"]*\/product\/(\d+)\/)"[\s\S]*?>/);
    const rawId = href.match(/\/product\/(\d+)\//)?.[1] || matchOne(block, /data-goodsno="([^"]+)"/);
    const image = normalizeUrl(matchOne(block, /<img[^>]+src="([^"]+)"[^>]+data-object-fit="contain"/), OFFMALL_BASE_URL);
    const brand = cleanText(matchOne(block, /<div class="item-brand-name">([\s\S]*?)<\/div>/));
    const name = cleanText(matchOne(block, /<div class="item-name">([\s\S]*?)<\/div>/));
    const code = cleanText(matchOne(block, /<div class="item-code">([\s\S]*?)<\/div>/));
    const rank = matchOne(block, /<span class="item-price-icon">[\s\S]*?<img[^>]+alt="([^"]*)"/i).toUpperCase();
    const price = Number(cleanText(matchOne(block, /<span class="font-en item-price-en">([\s\S]*?)<\/span>/)).replace(/[^\d]/g, ""));
    const isFresh = block.includes("入荷ホヤホヤ");

    return {
      id: `offmall-${rawId}`,
      source: "offmall",
      title: [brand, name, code].filter(Boolean).join(" "),
      price,
      condition: rank || (isFresh ? "New arrival" : "Listed"),
      shop: "OFFMALL / Hard Off",
      listedAt: "",
      url: normalizeUrl(href, OFFMALL_BASE_URL),
      image,
    };
  }).filter((listing) => listing.id !== "offmall-" && listing.title && listing.url);
}

function parseRakuma(html) {
  const blocks = html.match(/<div class="item">\s*<div class="item-box">[\s\S]*?(?=<div class="item">\s*<div class="item-box">|<\/section>)/g) || [];
  const listedAt = "";

  return blocks.map((block) => {
    const href = normalizeUrl(
      readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"[^>]+class="link_search_title"/)
        || readAttributeFromPattern(block, /<a[^>]+class="link_search_title"[^>]+href="([^"]+)"/),
      RAKUMA_BASE_URL,
    );
    const rawId = readAttributeFromPattern(block, /data-rat-itemid="([^"]+)"/).split("/").at(-1) || href.match(/item\.fril\.jp\/([^/?#]+)/)?.[1] || "";
    const title = cleanText(readAttributeFromPattern(block, /data-rat-item_name="([^"]+)"/))
      || cleanText(matchOne(block, /<p class="item-box__item-name">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/));
    const price = Number(readAttributeFromPattern(block, /data-rat-price="([^"]+)"/) || readAttributeFromPattern(block, /data-content="(\d+)"/));
    const brand = cleanText(matchOne(block, /<a[^>]+class="brand-name"[^>]*>([\s\S]*?)<\/a>/));
    const categoryId = readAttributeFromPattern(block, /data-rat-igenre="([^"]+)"/);
    const image = createSourcePlaceholderImage("Rakuma", "#12a05c");

    return {
      id: `rakuma-${rawId}`,
      source: "rakuma",
      title,
      price,
      condition: block.includes("soldout") || block.includes("売り切れ") ? "Sold" : "Listed",
      shop: brand ? `Rakuma · ${brand}` : "Rakuma",
      listedAt,
      url: href,
      image,
      categoryId,
    };
  }).filter((listing) => listing.id !== "rakuma-" && listing.title && listing.url);
}

async function hydrateRakumaThumbnails(listings) {
  const targets = listings
    .filter((listing) => listing.image.startsWith("data:image/svg+xml"))
    .slice(0, RAKUMA_THUMBNAIL_LIMIT);

  for (let index = 0; index < targets.length; index += RAKUMA_THUMBNAIL_BATCH_SIZE) {
    const batch = targets.slice(index, index + RAKUMA_THUMBNAIL_BATCH_SIZE);
    const images = await Promise.all(batch.map((listing) => fetchRakumaThumbnail(listing.url)));

    images.forEach((image, imageIndex) => {
      if (image) {
        batch[imageIndex].image = image;
      }
    });

    if (index + RAKUMA_THUMBNAIL_BATCH_SIZE < targets.length) {
      await wait(250);
    }
  }
}

async function fetchRakumaThumbnail(url) {
  if (!isAllowedRakumaItemUrl(url)) return "";
  if (rakumaThumbnailCache.has(url)) return rakumaThumbnailCache.get(url);

  try {
    const response = await fetch(url, {
      redirect: "error",
      headers: {
        "user-agent": USER_AGENT,
        "accept-language": "ja,en-US;q=0.9,en;q=0.8",
      },
    });

    if (!response.ok) {
      rakumaThumbnailCache.set(url, "");
      return "";
    }

    const image = extractRakumaThumbnail(await response.text());
    rakumaThumbnailCache.set(url, image);
    return image;
  } catch {
    rakumaThumbnailCache.set(url, "");
    return "";
  }
}

function extractRakumaThumbnail(html) {
  const image = normalizeUrl(
    readAttributeFromPattern(html, /<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)
      || readAttributeFromPattern(html, /<meta[^>]+content="([^"]+)"[^>]+property="og:image"/i)
      || matchOne(html, /<img[^>]+src="([^"]*img\.fril\.jp[^"]+)"/i),
    RAKUMA_BASE_URL,
  );
  return createRakumaImageProxyUrl(image);
}

function createRakumaImageProxyUrl(image) {
  if (!isAllowedRakumaImageUrl(image)) return image;
  return `/api/rakuma-image?url=${encodeURIComponent(image)}`;
}

function parseMercari(cards) {
  return cards.map((card) => {
    const href = normalizeUrl(card.href, MERCARI_BASE_URL);
    const rawId = card.itemId || href.match(/\/item\/(m\d+)/)?.[1] || "";
    const label = cleanMercariText(card.label || card.alt)
      .replace(/^(?:Image|Thumbnail) of\s+/i, "");
    const price = parseMercariPrice(card.priceText) || parseMercariPrice(label) || parseMercariPrice(card.text);
    const title = cleanMercariText(card.title)
      || cleanMercariTitle(label, price)
      || cleanMercariTitle(card.text, price);
    const isAuction = /Bid\s*¥/i.test(card.text);

    return {
      id: `mercari-${rawId}`,
      source: "mercari",
      title,
      price,
      condition: isAuction ? "Mercari auction" : "Listed",
      shop: "Mercari",
      listedAt: "",
      url: href,
      image: normalizeUrl(card.image, MERCARI_BASE_URL),
    };
  }).filter((listing) => listing.id !== "mercari-" && listing.title && listing.url);
}

function parseMercariApiPayload(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];

  return items.slice(0, MERCARI_RESULT_LIMIT).map((item) => {
    const rawId = String(item.id || "");
    const image = item.thumbnails?.[0] || item.photos?.[0]?.uri || "";

    return {
      id: `mercari-${rawId}`,
      source: "mercari",
      title: cleanMercariText(item.name || item.title),
      price: Number(item.price || 0),
      condition: item.auction ? "Mercari auction" : "Listed",
      shop: "Mercari",
      listedAt: normalizeSourceListedAt(unixTimestampToIso(Number(item.created || 0))),
      url: normalizeUrl(`/en/item/${rawId}`, MERCARI_BASE_URL),
      image: normalizeUrl(image, MERCARI_BASE_URL),
    };
  }).filter((listing) => /^mercari-m\d+$/.test(listing.id) && listing.title && listing.url);
}

function parseCraigslistRegion(html, options) {
  const sourceId = options.sourceId || "craigslist";
  const label = options.label || "Craigslist";
  const baseUrl = options.baseUrl || CRAIGSLIST_SFBAY_BASE_URL;
  const structuredListings = parseCraigslistStructuredListings(html, baseUrl);
  const blocks = splitHtmlBlocks(html, /<li class="cl-static-search-result"(?=[\s>])/g);
  const listedAt = "";

  return blocks.map((block, index) => {
    const href = normalizeUrl(readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"/i), baseUrl);
    const rawId = href.match(/\/(\d+)\.html(?:$|\?)/)?.[1] || `${Date.now()}-${index}`;
    const structured = structuredListings.get(index) || {};
    const title = cleanText(matchOne(block, /class="title">([\s\S]*?)<\/div>/i)) || structured.title || "";
    const price = parseUsdPrice(matchOne(block, /class="price">([\s\S]*?)<\/div>/i)) || structured.price || 0;
    const location = cleanText(matchOne(block, /class="location">([\s\S]*?)<\/div>/i)) || structured.location || "";

    return {
      id: `${sourceId}-${rawId}`,
      source: sourceId,
      title,
      price,
      condition: isWantedListingTitle(title) ? "Wanted" : "Listed",
      shop: location ? `${label} · ${location}` : label,
      listedAt,
      url: href,
      image: structured.image || "",
      categoryPath: ["For Sale", "Musical Instruments"],
    };
  }).filter((listing) => listing.id !== `${sourceId}-` && listing.title && listing.url);
}

function parseCraigslistMarkdown(markdown, options) {
  const sourceId = options.sourceId || "craigslist";
  const label = options.label || "Craigslist";
  const baseUrl = options.baseUrl || CRAIGSLIST_SFBAY_BASE_URL;
  const listedAt = "";
  const imageByListingUrl = new Map();
  const imagePattern = /\[!\[[^\]]*]\((https:\/\/images\.craigslist\.org\/[^)\s]+)\)]\((https:\/\/[^)\s]+\/(\d+)\.html)\)/g;
  const titlePattern = /\[([^\]\n]+)]\((https:\/\/[^)\s]+\/(\d+)\.html)\)/g;
  const titleMatches = [];
  let imageMatch;

  while ((imageMatch = imagePattern.exec(markdown)) !== null) {
    imageByListingUrl.set(imageMatch[2], imageMatch[1]);
  }

  let titleMatch;
  while ((titleMatch = titlePattern.exec(markdown)) !== null) {
    const title = cleanMarkdownText(titleMatch[1]);
    if (!title || title.includes("![") || /^no image/i.test(title)) continue;
    titleMatches.push({
      index: titleMatch.index,
      endIndex: titleMatch.index + titleMatch[0].length,
      title,
      url: normalizeUrl(titleMatch[2], baseUrl),
      rawId: titleMatch[3],
    });
  }

  return titleMatches.map((match, index) => {
    const nextIndex = titleMatches[index + 1]?.index ?? markdown.length;
    const detail = markdown.slice(match.endIndex, nextIndex);
    const lines = detail.split(/\n+/).map((line) => cleanMarkdownText(line)).filter(Boolean);
    const priceLine = lines.find((line) => /^\$[\d,.]+/.test(line));
    const locationLine = lines.find((line) => /\b(?:min|mins|h|hr|hrs|d|day|days)\s+ago\b/i.test(line));
    const location = locationLine
      ? cleanMarkdownText(locationLine.replace(/^.*?\bago\b/i, ""))
      : "";

    return {
      id: `${sourceId}-${match.rawId}`,
      source: sourceId,
      title: match.title,
      price: parseUsdPrice(priceLine),
      condition: isWantedListingTitle(match.title) ? "Wanted" : "Listed",
      shop: location ? `${label} · ${location}` : label,
      listedAt,
      url: match.url,
      image: imageByListingUrl.get(match.url) || "",
      categoryPath: ["For Sale", "Musical Instruments"],
    };
  }).filter((listing) => listing.id !== `${sourceId}-` && listing.title && listing.url);
}

function isWantedListingTitle(title) {
  return /^(?:looking\s+for|wanted|i\s+buy)\b/i.test(cleanMarkdownText(title));
}

function parseCraigslistStructuredListings(html, baseUrl = CRAIGSLIST_SFBAY_BASE_URL) {
  const json = matchOne(html, /<script[^>]+id="ld_searchpage_results"[^>]*>([\s\S]*?)<\/script>/i);
  const listingsByIndex = new Map();
  if (!json.trim()) return listingsByIndex;

  try {
    const payload = JSON.parse(json.trim());
    (payload.itemListElement || []).forEach((entry, index) => {
      const item = entry?.item || {};
      const offer = item.offers || {};
      const place = offer.availableAtOrFrom || {};
      const address = place.address || {};
      const image = Array.isArray(item.image) ? item.image[0] : item.image;
      const position = Number(entry.position);

      listingsByIndex.set(Number.isFinite(position) ? position : index, {
        title: cleanText(String(item.name || "")),
        price: parseUsdPrice(offer.price),
        image: normalizeUrl(String(image || ""), baseUrl),
        location: cleanText(String(address.addressLocality || "")),
      });
    });
  } catch {
    return listingsByIndex;
  }

  return listingsByIndex;
}

function parseUsdPrice(value) {
  const rawPrice = String(value || "").match(/([\d,.]+)/)?.[1] || "";
  return rawPrice ? Number(rawPrice.replace(/[^\d.]/g, "")) : 0;
}

function parseShopifyDollarPrice(value) {
  const rawValue = String(value ?? "").trim();
  if (/^\d+$/.test(rawValue) && Number(rawValue) >= 10000) {
    return Number(rawValue) / 100;
  }

  if (Number.isFinite(Number(value)) && Number(value) > 0) {
    return Number(value);
  }
  return parseUsdPrice(value);
}

function createBayAreaStoreCondition(value = "") {
  const normalized = normalizeText(value);
  if (/(pre-owned|preowned|used|vintage|consign|second hand)/i.test(normalized)) return "Used";
  if (/(open box|demo|b-stock|b stock)/i.test(normalized)) return "Open box";
  return "Listed";
}

function normalizeStarvingMusicianImage(value = "") {
  const firstValue = String(value || "").split(/\s+/)[0];
  const resolved = normalizeRelativeUrl(firstValue, STARVING_MUSICIAN_BASE_URL);

  try {
    const url = new URL(resolved);
    const embeddedImage = url.searchParams.get("url");
    return embeddedImage ? normalizeRelativeUrl(embeddedImage, STARVING_MUSICIAN_BASE_URL) : resolved;
  } catch {
    return resolved;
  }
}

function normalizeGelbMusicImage(value = "") {
  const image = normalizeRelativeUrl(value, GELB_MUSIC_BASE_URL);
  return /noImage|loading\.svg/i.test(image) ? "" : image;
}

function isBayAreaStoreGearText(value = "", term = "") {
  const searchable = normalizeText(value);
  if (!searchable) return false;
  if (/\b(class|classes|lesson|workshop|event|shirt|tote|mug|gift card|vinyl|cassette|cd|book|poster|sticker|hat|cap|coloring book|record store day)\b/i.test(searchable)) {
    return false;
  }

  const gearPattern = /(synth|synthesizer|keyboard|keytar|module|eurorack|modular|drum machine|drumcomputer|sampler|sequencer|groovebox|groove box|midi|controller|effects?|pedal|processor|mixer|interface|preamp|compressor|delay|reverb|echo|filter|oscillator|vco|lfo|roland|moog|korg|akai|elektron|arturia|novation|sequential|oberheim|arp|yamaha|waldorf|teenage engineering|buchla|erica synths|make noise|instruo|mutable|intellijel|noise engineering|conductive labs|sonicware|ciat-lonbarde|mpc|mc-707|tr-\d|juno|jupiter|prophet|minimoog|odyssey|fizmo)/i;
  if (gearPattern.test(searchable)) return true;

  const variants = createSourceSearchTermVariants(term);
  return variants.some((variant) => termMatches(searchable, variant));
}

function parseReverb(data, options = {}) {
  const sourceId = options.sourceId || "reverb";
  return (data?.listings || []).map((item) => {
    const rawId = String(item.id || "");
    const categories = Array.isArray(item.categories)
      ? item.categories.map((category) => cleanText(String(category.full_name || ""))).filter(Boolean)
      : [];
    const condition = [
      cleanText(String(item.condition?.display_name || "")),
      item.state?.description && item.state?.slug !== "live" ? cleanText(String(item.state.description)) : "",
      ...categories,
    ].filter(Boolean).join(" · ") || "Listed";

    return {
      id: `${sourceId}-${rawId}`,
      source: sourceId,
      region: options.region || "japan",
      currency: options.currency || "JPY",
      title: cleanText(String(item.title || [item.make, item.model].filter(Boolean).join(" "))),
      price: parseReverbPrice(item.price),
      condition,
      shop: cleanText(String(item.shop_name || "")),
      listedAt: normalizeSourceListedAt(item.published_at || item.created_at),
      url: normalizeUrl(item._links?.web?.href || `/item/${rawId}`, REVERB_BASE_URL),
      image: normalizeUrl(
        item.photos?.[0]?._links?.large_crop?.href
          || item.photos?.[0]?._links?.small_crop?.href
          || item._links?.photo?.href
          || "",
        REVERB_BASE_URL,
      ),
      categoryPath: categories,
      availability: item.state?.slug || "",
    };
  }).filter((listing) => listing.id !== `${sourceId}-` && listing.title && listing.url && listing.price > 0);
}

function parseEbayBrowse(data, options = {}) {
  const sourceId = options.sourceId || "ebay-us";
  const baseUrl = options.baseUrl || "https://www.ebay.com";
  return (data?.itemSummaries || []).map((item) => {
    const rawId = String(item.itemId || item.legacyItemId || "");
    const categories = Array.isArray(item.categories)
      ? item.categories.map((category) => cleanText(String(category.categoryName || ""))).filter(Boolean)
      : [];
    const location = [
      cleanText(String(item.itemLocation?.city || "")),
      cleanText(String(item.itemLocation?.stateOrProvince || "")),
    ].filter(Boolean).join(", ");
    const condition = [
      cleanText(String(item.condition || "")),
      item.buyingOptions?.includes("AUCTION") ? "Auction" : "",
      location,
    ].filter(Boolean).join(" · ") || "Listed";

    return {
      id: `${sourceId}-${rawId}`,
      source: sourceId,
      region: options.region || "bay-area",
      currency: options.currency || "USD",
      title: cleanText(String(item.title || "")),
      price: parseEbayPrice(item.price),
      condition,
      shop: cleanText(String(item.seller?.username || "")),
      listedAt: normalizeSourceListedAt(item.itemCreationDate || item.itemOriginDate),
      url: normalizeUrl(item.itemWebUrl || "", baseUrl),
      image: normalizeUrl(
        item.image?.imageUrl
          || item.thumbnailImages?.[0]?.imageUrl
          || item.additionalImages?.[0]?.imageUrl
          || "",
        baseUrl,
      ),
      categoryPath: categories.length ? categories : [cleanText(String(item.categoryPath || ""))].filter(Boolean),
      availability: item.itemEndDate ? `Ends ${item.itemEndDate}` : "",
    };
  }).filter((listing) => listing.id !== `${sourceId}-` && listing.title && listing.url && listing.price > 0);
}

function parseShopifySuggestProducts(data, options = {}, term = "") {
  const sourceId = options.sourceId || "shopify";
  const listedAt = "";
  const products = data?.resources?.results?.products || [];

  return products.map((product) => {
    const handle = String(product.handle || product.url?.match(/\/products\/([^/?#]+)/)?.[1] || product.id || "");
    const title = cleanText(String(product.title || ""));
    const description = cleanText(String(product.body || ""));
    const productType = cleanText(String(product.type || ""));
    const vendor = cleanText(String(product.vendor || ""));
    const price = parseShopifyDollarPrice(product.price_min || product.price || product.price_max);
    const url = normalizeRelativeUrl(product.url || `/products/${handle}`, options.baseUrl);
    const image = normalizeRelativeUrl(product.image || "", options.baseUrl);
    const availability = product.available === false ? "Sold out" : "In stock";
    const condition = createBayAreaStoreCondition(`${title} ${description} ${productType}`);

    return {
      id: `${sourceId}-${handle || product.id || normalizeText(title)}`,
      source: sourceId,
      region: options.region || "bay-area",
      currency: "USD",
      title,
      price,
      priceLabel: price > 0 ? "" : "See store",
      condition,
      availability,
      shop: vendor ? `${options.shop || sourceId} · ${vendor}` : options.shop || sourceId,
      listedAt,
      url,
      image,
      description,
      categoryPath: [...(options.categoryPath || ["Bay Area Shops"]), productType].filter(Boolean),
    };
  }).filter((listing) => (
    listing.id !== `${sourceId}-`
    && listing.title
    && listing.url
    && listing.availability !== "Sold out"
    && isBayAreaStoreGearText(`${listing.title} ${listing.description || ""} ${listing.condition || ""} ${listing.shop || ""}`, term)
  ));
}

function parseStarvingMusician(html, term = "") {
  const blocks = splitHtmlBlocks(html, /<a href="\/product\//g).slice(0, 48);
  const listedAt = "";

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"/i);
    const url = normalizeRelativeUrl(href, STARVING_MUSICIAN_BASE_URL);
    const rawId = url.match(/\/product\/([^?#]+)/)?.[1]?.replace(/\//g, "-") || href;
    const title = cleanText(matchOne(block, /<h3[^>]*>([\s\S]*?)<\/h3>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const price = parseUsdPrice(matchOne(block, /<p[^>]+class="[^"]*\btext-md\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i));
    const location = cleanText(matchOne(block, /<div[^>]+class="[^"]*\babsolute\b[^"]*\btop-2\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i));
    const image = normalizeStarvingMusicianImage(
      readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i)
        || readAttributeFromPattern(block, /<img[^>]+srcSet="([^"]+)"/i),
    );

    return {
      id: `starving-musician-${rawId}`,
      source: "starving-musician",
      region: "bay-area",
      currency: "USD",
      title,
      price,
      priceLabel: price > 0 ? "" : "See store",
      condition: createBayAreaStoreCondition(title),
      shop: location ? `The Starving Musician · ${location}` : "The Starving Musician",
      location,
      listedAt,
      url,
      image,
      categoryPath: ["Bay Area Shops"],
    };
  }).filter((listing) => (
    listing.id !== "starving-musician-"
    && listing.title
    && listing.url
    && isBayAreaStoreGearText(`${listing.title} ${listing.condition || ""}`, term)
  ));
}

function parseGelbMusic(html, term = "") {
  const blocks = splitHtmlBlocks(html, /<li class="product"(?=[\s>])/g).slice(0, 48);
  const listedAt = "";

  return blocks.map((block) => {
    const url = normalizeRelativeUrl(readAttributeFromPattern(block, /<h4 class="card-title">[\s\S]*?<a[^>]+href="([^"]+)"/i), GELB_MUSIC_BASE_URL);
    const rawId = matchOne(block, /data-product-id="([^"]+)"/i)
      || matchOne(block, /compare-(\d+)/i)
      || url.match(/\/([^/?#]+)\/?(?:\?|$)/)?.[1]
      || "";
    const title = cleanText(matchOne(block, /<h4 class="card-title">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const brand = cleanText(matchOne(block, /<div class="brandName"[^>]*>([\s\S]*?)<\/div>/i));
    const price = parseUsdPrice(matchOne(block, /<div class="card-price"[^>]*>([\s\S]*?)<\/div>\s*<div class="card-btn">/i) || block);
    const image = normalizeGelbMusicImage(
      readAttributeFromPattern(block, /<img[^>]+data-src="([^"]+)"/i)
        || readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i),
    );
    const isOutOfStock = /out of stock|sold out/i.test(cleanText(block));

    return {
      id: `gelb-music-${rawId}`,
      source: "gelb-music",
      region: "bay-area",
      currency: "USD",
      title,
      price,
      priceLabel: price > 0 ? "" : "See store",
      condition: isOutOfStock ? "Out of stock" : createBayAreaStoreCondition(title),
      availability: isOutOfStock ? "Out of stock" : "In stock",
      shop: brand ? `Gelb Music · ${brand}` : "Gelb Music",
      listedAt,
      url,
      image,
      categoryPath: ["Bay Area Shops"],
    };
  }).filter((listing) => (
    listing.id !== "gelb-music-"
    && listing.title
    && listing.url
    && listing.availability !== "Out of stock"
    && isBayAreaStoreGearText(`${listing.title} ${listing.condition || ""} ${listing.shop || ""}`, term)
  ));
}

function parseMainDrag(html) {
  const productList = matchOne(html, /<div class="product-list product-list--collection">([\s\S]*?)<div class="pagination/i) || html;
  const blocks = splitHtmlBlocks(productList, /<div class="product-item\b/g).slice(0, 36);
  const listedAt = "";

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<a[^>]+class="product-item__image-wrapper[^"]*"[^>]+href="([^"]+)"/i)
      || readAttributeFromPattern(block, /<a[^>]+href="([^"]+)"[^>]+class="product-item__title/i)
      || readAttributeFromPattern(block, /<a[^>]+class="product-item__title[^"]*"[^>]+href="([^"]+)"/i);
    const url = normalizeRelativeUrl(href, MAIN_DRAG_BASE_URL);
    const rawId = url.match(/\/products\/([^/?#]+)/)?.[1] || href;
    const title = cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i))
      || cleanText(matchOne(block, /<a[^>]+class="product-item__title[^"]*"[^>]*>([\s\S]*?)<\/a>/i));
    const priceHtml = matchOne(block, /<div class="product-item__price-list price-list">([\s\S]*?)<\/div>/i);
    const price = parseUsdPrice(priceHtml);
    const image = normalizeShopifySizedImage(
      readAttributeFromPattern(block, /<img[^>]+class="product-item__primary-image[^"]*"[^>]+data-src="([^"]+)"/i)
        || readAttributeFromPattern(block, /<img[^>]+data-src="([^"]+)"[^>]+class="product-item__primary-image/i)
        || readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i),
      MAIN_DRAG_BASE_URL,
    );

    return {
      id: `main-drag-${rawId}`,
      source: "main-drag",
      region: "east-coast",
      currency: "USD",
      title,
      price,
      condition: title.toLowerCase().includes("used") || title.toLowerCase().includes("vintage") ? "Used" : "Listed",
      shop: "Main Drag Music",
      listedAt,
      url,
      image,
      categoryPath: ["East Coast Shops"],
    };
  }).filter((listing) => listing.id !== "main-drag-" && listing.title && listing.url && listing.price > 0);
}

function getRogueMusicSearches(term = "") {
  const normalized = normalizeText(term);
  const searches = [];

  if (/(drum|sequencer|sampler|mpc|sp-404|tr-|rhythm)/.test(normalized)) {
    searches.push({ d: "Category", v: "DrumMach_Sequencer" });
  }

  if (/(pro audio|recording|mixer|preamp|compressor|interface|microphone|mic|monitor)/.test(normalized)) {
    searches.push({ d: "Category", v: "ProAudio" });
  }

  if (/(vintage|prophet|juno|jupiter|oberheim|moog|arp|rhodes|wurlitzer)/.test(normalized)) {
    searches.push({ d: "SubCat2", v: "Vintage" });
  }

  if (isGenericRogueMusicTerm(term) || searches.length === 0) {
    searches.push({ d: "Category", v: "Keys_Synth" });
  }

  if (!isGenericRogueMusicTerm(term) && /^[a-z0-9][a-z0-9 ._-]{1,40}$/i.test(String(term || "").trim())) {
    searches.push({ d: "Brand", v: String(term).trim() });
  }

  const seen = new Set();
  return searches.filter((search) => {
    const key = `${search.d}:${search.v}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isGenericRogueMusicTerm(term = "") {
  const normalized = normalizeText(term);
  return [
    "synth",
    "synths",
    "synthesizer",
    "synthesizers",
    "keyboard",
    "keyboards",
    "sampler",
    "samplers",
    "drum machine",
    "drum machines",
    "sequencer",
    "sequencers",
    "pro audio",
    "recording",
    "vintage",
  ].some((value) => normalized === normalizeText(value));
}

function rogueListingMatchesTerm(listing, term) {
  const searchable = normalizeText([
    listing.title,
    listing.description,
    listing.condition,
    ...(Array.isArray(listing.categoryPath) ? listing.categoryPath : []),
  ].filter(Boolean).join(" "));

  return createSourceSearchTermVariants(term).some((variant) => termMatches(searchable, variant));
}

function parseRogueMusic(html, search = {}) {
  const blocks = splitHtmlBlocks(html, /<div class="box" itemprop="itemListElement"(?=[\s>])/g).slice(0, 80);
  const listedAt = "";

  return blocks.map((block) => {
    const detailUrl = normalizeRelativeUrl(readAttributeFromPattern(block, /<link[^>]+itemprop="url"[^>]+href="([^"]+)"/i), ROGUE_MUSIC_BASE_URL);
    const rawId = detailUrl.match(/[?&]p=(\d+)/)?.[1]
      || normalizeText(`${search.d || "rogue"}-${search.v || ""}-${matchOne(block, /itemprop="position" content="([^"]+)"/i)}`);
    const title = cleanText(matchOne(block, /<p[^>]+itemprop="name"[^>]*class="itemname"[^>]*>([\s\S]*?)<\/p>/i));
    const description = cleanText(matchOne(block, /<p[^>]+class="itemlistdescription"[^>]*>([\s\S]*?)<\/p>/i));
    const condition = cleanText(matchOne(block, /<p[^>]+class="itemtag"[^>]*>([\s\S]*?)<\/p>/i)) || "Used";
    const price = Number(matchOne(block, /itemprop="price"[^>]*>([\d,.]+)<\/span>/i).replace(/[^\d.]/g, ""));
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+itemprop="image"[^>]+src="([^"]+)"/i), ROGUE_MUSIC_BASE_URL);
    const brand = cleanText(matchOne(block, /itemprop="brand">([\s\S]*?)<\/div>/i));
    const model = cleanText(matchOne(block, /itemprop="model">([\s\S]*?)<\/div>/i));

    return {
      id: `rogue-music-${rawId}`,
      source: "rogue-music",
      region: "east-coast",
      currency: "USD",
      title: title || [brand, model].filter(Boolean).join(" "),
      price,
      condition,
      shop: "Rogue Music",
      listedAt,
      url: detailUrl || new URL("/golink5.php", ROGUE_MUSIC_BASE_URL).toString(),
      image,
      description,
      categoryPath: ["East Coast Shops", search.v || ""].filter(Boolean),
    };
  }).filter((listing) => listing.id !== "rogue-music-" && listing.title && listing.url && listing.price > 0);
}

function parseThreeWave(html) {
  const blocks = splitHtmlBlocks(html, /<li class="product"(?=[\s>])/g).slice(0, 48);
  const listedAt = "";

  return blocks.map((block) => {
    const rawId = matchOne(block, /data-test="card-([^"]+)"/i)
      || matchOne(block, /data-product-id="([^"]+)"/i)
      || normalizeText(matchOne(block, /<h3 class="card-title">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i));
    const url = normalizeRelativeUrl(readAttributeFromPattern(block, /<h3 class="card-title">[\s\S]*?<a[^>]+href="([^"]+)"/i), "https://threewavemusic.com");
    const title = cleanText(matchOne(block, /<h3 class="card-title">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const brand = cleanText(matchOne(block, /data-test-info-type="brandName"[^>]*>([\s\S]*?)<\/p>/i));
    const price = parseUsdPrice(matchOne(block, /data-test-info-type="price"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i) || block);
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i), "https://threewavemusic.com");
    const isOutOfStock = /out of stock/i.test(cleanText(block));

    return {
      id: `three-wave-${rawId}`,
      source: "three-wave",
      region: "east-coast",
      currency: "USD",
      title,
      price,
      condition: isOutOfStock ? "Out of stock" : "Listed",
      availability: isOutOfStock ? "Out of stock" : "In stock",
      shop: brand ? `Three Wave · ${brand}` : "Three Wave",
      listedAt,
      url,
      image,
      categoryPath: ["East Coast Shops"],
    };
  }).filter((listing) => listing.id !== "three-wave-" && listing.title && listing.url && listing.price > 0 && listing.availability !== "Out of stock");
}

function parseShopifySearchCards(html, options = {}) {
  const sourceId = options.sourceId || "shopify";
  const baseUrl = options.baseUrl || "";
  const blocks = splitHtmlBlocks(html, /<(?:li|div)[^>]+class="[^"]*(?:grid__item|product-card-wrapper)[^"]*"/g).slice(0, 36);
  const listedAt = "";

  return blocks.map((block) => {
    const href = readAttributeFromPattern(block, /<h3[^>]+class="card__heading[^"]*"[\s\S]*?<a[^>]+href="([^"]+)"/i)
      || readAttributeFromPattern(block, /<a[^>]+href="([^"]*\/products\/[^"]+)"/i);
    const url = normalizeRelativeUrl(href, baseUrl);
    const rawId = url.match(/\/products\/([^/?#]+)/)?.[1] || href;
    const title = cleanText(matchOne(block, /<h3[^>]+class="card__heading[^"]*"[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i), baseUrl);
    const priceText = cleanText(matchOne(block, /<div class="[^"]*\bprice\b[^"]*"[\s\S]*?<\/div>\s*<\/div>/i));
    const price = parseUsdPrice(priceText);

    return {
      id: `${sourceId}-${rawId}`,
      source: sourceId,
      region: "east-coast",
      currency: "USD",
      title,
      price,
      priceLabel: price > 0 ? "" : "See store",
      condition: options.conditionFallback || "Listed",
      shop: options.shop || sourceId,
      listedAt,
      url,
      image,
      categoryPath: ["East Coast Shops"],
    };
  }).filter((listing) => listing.id !== `${sourceId}-` && listing.title && listing.url);
}

function parseToneTweakersSearch(html) {
  const blocks = splitHtmlBlocks(html, /<article class="result [^"]*item-product\b/g).slice(0, 36);
  const listedAt = "";

  return blocks.map((block) => {
    const url = normalizeRelativeUrl(readAttributeFromPattern(block, /<p class="title">[\s\S]*?<a[^>]+href="([^"]+)"/i)
      || readAttributeFromPattern(block, /<a class="overlay"[^>]+href="([^"]+)"/i), "https://tonetweakers.com");
    const rawId = url.match(/\/products\/([^/?#]+)/)?.[1] || url;
    const title = cleanText(matchOne(block, /<p class="title">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i))
      || cleanText(readAttributeFromPattern(block, /<img[^>]+alt="([^"]+)"/i));
    const brand = cleanText(matchOne(block, /<p class="brand">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i));
    const image = normalizeRelativeUrl(readAttributeFromPattern(block, /<img[^>]+src="([^"]+)"/i), "https://tonetweakers.com");
    const type = cleanText(readAttributeFromPattern(block, /<article[^>]+data-type="([^"]*)"/i));

    return {
      id: `tone-tweakers-${rawId}`,
      source: "tone-tweakers",
      region: "east-coast",
      currency: "USD",
      title,
      price: 0,
      priceLabel: "Contact",
      condition: type || "Listed",
      shop: brand ? `Tone Tweakers · ${brand}` : "Tone Tweakers",
      listedAt,
      url,
      image,
      categoryPath: ["East Coast Shops", type].filter(Boolean),
    };
  }).filter((listing) => listing.id !== "tone-tweakers-" && listing.title && listing.url);
}

async function hydrateShopifySearchListings(listings, options = {}) {
  const targets = listings.slice(0, options.limit || listings.length);
  const enriched = await mapWithConcurrency(targets, 4, async (listing) => {
    const handle = listing.url.match(/\/products\/([^/?#]+)/)?.[1];
    if (!handle) return listing;

    try {
      const response = await fetch(new URL(`/products/${handle}.js`, options.baseUrl), {
        headers: {
          "user-agent": USER_AGENT,
          "accept": "application/json,text/javascript,*/*",
          "accept-language": "en-US,en;q=0.9",
        },
      });
      if (!response.ok) return listing;
      const product = await response.json();
      return mergeShopifyProductListing(listing, product, options);
    } catch {
      return listing;
    }
  });

  return enriched.filter((listing) => listing.title && listing.url);
}

function mergeShopifyProductListing(listing, product = {}, options = {}) {
  const rawPrice = Number(product.price_min || product.price || product.variants?.find((variant) => variant.available)?.price || 0);
  const price = options.priceMode === "alto-localized"
    ? rawPrice / 10000
    : rawPrice / 100;
  const hasPrice = Number.isFinite(price) && price > 0;
  const image = normalizeRelativeUrl(product.featured_image || product.images?.[0] || listing.image, options.baseUrl);

  return {
    ...listing,
    title: cleanText(String(product.title || listing.title)),
    price: hasPrice ? price : listing.price,
    priceLabel: hasPrice ? "" : listing.priceLabel,
    condition: createShopifyCondition(product, listing.condition),
    shop: product.vendor ? `${listing.shop.split(" · ")[0]} · ${cleanText(String(product.vendor))}` : listing.shop,
    image,
    availability: product.available === false ? "Sold out" : listing.availability || "",
  };
}

function createShopifyCondition(product = {}, fallback = "Listed") {
  const variantTitle = product.variants?.find((variant) => variant.available)?.title || product.variants?.[0]?.title || "";
  return [cleanText(String(product.type || "")), cleanText(String(variantTitle || ""))]
    .filter((value) => value && value !== "Default Title")
    .join(" · ") || fallback;
}

function parseReverbPrice(price) {
  if (!price) return 0;
  if (price.currency === "JPY") return Number(String(price.amount || "").replace(/[^\d]/g, ""));
  return Number(String(price.amount_cents || "0").replace(/[^\d]/g, "")) / 100;
}

function parseEbayPrice(price) {
  if (!price) return 0;
  return Number(String(price.value || price.convertedFromValue || "0").replace(/[^\d.]/g, ""));
}

function parseMercariPrice(value) {
  const text = cleanMercariText(value);
  const yenMarkMatch = text.match(/(?:Bid\s*)?¥\s*([\d,]+)/i);
  if (yenMarkMatch) return Number(yenMarkMatch[1].replace(/[^\d]/g, ""));

  const yenMatches = [...text.matchAll(/([\d,]+)\s*yen\b/gi)];
  const lastYenMatch = yenMatches.at(-1);
  return lastYenMatch ? Number(lastYenMatch[1].replace(/[^\d]/g, "")) : 0;
}

function cleanMercariTitle(value, price) {
  const pricePattern = price ? String(price).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : "";

  return cleanMercariText(value)
    .replace(/^Image of\s+/i, "")
    .replace(/^Bid\s*¥\s*[\d,]+\s*/i, "")
    .replace(/^¥\s*[\d,]+\s*/i, "")
    .replace(pricePattern ? new RegExp(`\\s*${pricePattern}\\s*yen\\s*$`, "i") : /$/g, "")
    .replace(/\s*yen\s*$/i, "")
    .trim();
}

function cleanMercariText(value) {
  return (value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function cloneListings(listings) {
  return listings.map((listing) => ({ ...listing }));
}

function isPlaceholderImage(image) {
  return !image || image.startsWith("data:image/svg+xml");
}

function pruneMercariCache() {
  const now = Date.now();
  for (const [key, cached] of mercariCache) {
    if (now - cached.createdAt >= MERCARI_CACHE_TTL_MS) {
      mercariCache.delete(key);
    }
  }
}

function parseYahooFleamarket(html) {
  const script = matchOne(html, /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
  if (!script) return [];

  const data = JSON.parse(script);
  const items = data?.props?.initialState?.searchState?.search?.result?.items || [];

  return items.map((item) => {
    const rawId = String(item.id || "");
    const categoryPath = Array.isArray(item.category?.path)
      ? item.category.path.map((category) => String(category.id)).filter(Boolean)
      : [];

    return {
      id: `yahoo-fleamarket-${rawId}`,
      source: "yahoo-fleamarket",
      title: cleanText(String(item.title || "")),
      price: Number(item.price || 0),
      condition: formatYahooFleamarketCondition(item),
      shop: "Yahoo Fleamarket",
      listedAt: normalizeSourceListedAt(item.openTime),
      url: normalizeUrl(`/item/${rawId}`, YAHOO_FLEAMARKET_BASE_URL),
      image: normalizeUrl(item.thumbnailImageUrl || "", YAHOO_FLEAMARKET_BASE_URL),
      categoryId: item.category?.id ? String(item.category.id) : "",
      categoryPath,
    };
  }).filter((listing) => listing.id !== "yahoo-fleamarket-" && listing.title && listing.url);
}

function formatYahooFleamarketCondition(item) {
  const parts = [];
  if (item.itemStatus === "SOLD") parts.push("Sold");
  if (String(item.condition || "").startsWith("used")) parts.push("Used");
  if (String(item.condition || "").startsWith("new")) parts.push("New/unused");
  if (item.isPriceDown) parts.push("Price down");
  return parts.join(" · ") || "Listed";
}

function parseYahooAuctions(html) {
  const blocks = html.match(/<li class="Product">[\s\S]*?<\/li>/g) || [];

  const legacyListings = blocks.map((block) => {
    const rawId = matchOne(block, /data-auction-id="([^"]+)"/);
    const title = cleanText(readAttribute(block, "data-auction-title"));
    const image = normalizeUrl(readAttribute(block, "data-auction-img"), YAHOO_AUCTIONS_BASE_URL);
    const price = Number(readAttribute(block, "data-auction-price") || "0");
    const href = normalizeUrl(matchOne(block, /href="([^"]*\/jp\/auction\/[^"]+)"/), YAHOO_AUCTIONS_BASE_URL);
    const categoryId = readAttribute(block, "data-auction-category");
    const categoryPath = splitCategoryPath(readAttribute(block, "data-auction-categoryidpath"));
    const startTime = Number(matchOne(block, /st:(\d+)/)) || Number(matchOne(block, /stm=(\d+)/));
    const endTime = Number(matchOne(block, /data-auction-endtime="(\d+)"/)) || Number(matchOne(block, /end:(\d+)/)) || Number(matchOne(block, /etm=(\d+)/));
    const buyoutPrice = Number(readAttribute(block, "data-auction-buynowprice") || "0");
    const startPrice = Number(readAttribute(block, "data-auction-startprice") || "0");
    const bidCount = cleanText(matchOne(block, /<dd class="Product__bid">([\s\S]*?)<\/dd>/));
    const remainingTime = cleanText(matchOne(block, /<dd class="Product__time[^"]*"[^>]*>([\s\S]*?)<\/dd>/));

    return {
      id: `yahoo-auctions-${rawId}`,
      source: "yahoo-auctions",
      title,
      price,
      condition: createYahooAuctionCondition(bidCount, remainingTime, endTime),
      shop: "Yahoo Auctions",
      listedAt: normalizeSourceListedAt(unixTimestampToIso(startTime)),
      url: href,
      image,
      categoryId,
      categoryPath,
      auction: {
        currentPrice: price,
        buyoutPrice,
        startPrice,
        bidCount: Number(bidCount.replace(/[^\d]/g, "")) || 0,
        remainingTime,
        endAt: unixTimestampToIso(endTime) || "",
      },
    };
  }).filter((listing) => listing.id !== "yahoo-auctions-" && listing.title && listing.url);

  const listings = [...legacyListings, ...parseYahooAuctionsNextData(html)];
  return [...new Map(listings.map((listing) => [listing.id, listing])).values()];
}

function parseYahooAuctionsNextData(html) {
  const script = matchOne(html, /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
  if (!script) return [];

  let data;
  try {
    data = JSON.parse(script);
  } catch {
    return [];
  }

  const items = data?.props?.pageProps?.initialState?.search?.items?.listing?.items;
  if (!Array.isArray(items)) return [];

  return items.map((item) => {
    const rawId = String(item.auctionId || "");
    const bidCount = Number(item.bidCount || 0);
    const endTime = Date.parse(item.endTime || "");
    const endTimestamp = Number.isFinite(endTime) ? Math.floor(endTime / 1000) : 0;
    const buyoutPrice = Number(item.buyNowPrice || 0);
    const startPrice = Number(item.initPriceNoTax || 0);
    const price = Number(item.price || 0);

    return {
      id: `yahoo-auctions-${rawId}`,
      source: "yahoo-auctions",
      title: cleanText(String(item.title || "")),
      price,
      condition: createYahooAuctionCondition(bidCount ? String(bidCount) : "", "", endTimestamp),
      shop: "Yahoo Auctions",
      listedAt: normalizeSourceListedAt(item.startTime),
      url: normalizeUrl(`/jp/auction/${rawId}`, YAHOO_AUCTIONS_BASE_URL),
      image: normalizeUrl(item.imageUrl || "", YAHOO_AUCTIONS_BASE_URL),
      categoryId: item.category?.id ? String(item.category.id) : "",
      categoryPath: Array.isArray(item.categoryPath)
        ? item.categoryPath.map((category) => String(category?.id || "")).filter(Boolean)
        : [],
      auction: {
        currentPrice: price,
        buyoutPrice,
        startPrice,
        bidCount,
        remainingTime: "",
        endAt: normalizeSourceListedAt(item.endTime),
      },
    };
  }).filter((listing) => listing.id !== "yahoo-auctions-" && listing.title && listing.url);
}

function createYahooAuctionCondition(bidCount, remainingTime, endTime) {
  const parts = ["Auction"];
  if (bidCount) parts.push(`${bidCount} bids`);
  if (remainingTime) parts.push(`ends in ${remainingTime}`);
  if (!remainingTime && endTime) parts.push(`ends ${formatYahooEndDate(endTime)}`);
  return parts.join(" · ");
}

function formatYahooEndDate(timestamp) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp * 1000));
}

async function serveStatic(request, pathname, response) {
  await servePublicFile({ root: ROOT, pathname: resolveStaticPathname(pathname), request, response,
    transformHtml: (html) => applyLocalBetaFavicon(html, request) });
}

async function serveSearchPage(request, url, response) {
  const indexPath = join(ROOT, "index.html");
  const indexHtml = await readFile(indexPath, "utf8");
  const model = createSearchPageModel(url);
  const fallbackMarkup = createSearchFallbackMarkup(model);
  const html = applyLocalBetaFavicon(indexHtml, request)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(model.title)}</title>`)
    .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${escapeHtml(model.description)}" />`)
    .replace(/<link rel="canonical" href="[^"]*" \/>/, `<link rel="canonical" href="${escapeHtml(model.canonical)}" />\n    <meta name="robots" content="noindex,follow" />`)
    .replace(/<meta property="og:title" content="[^"]*" \/>/, `<meta property="og:title" content="${escapeHtml(model.title)}" />`)
    .replace(/<meta property="og:description" content="[^"]*" \/>/, `<meta property="og:description" content="${escapeHtml(model.description)}" />`)
    .replace(/<meta property="og:url" content="[^"]*" \/>/, `<meta property="og:url" content="${escapeHtml(model.canonical)}" />`)
    .replace("<body>", `<body>\n    ${fallbackMarkup}`);

  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(html);
}

function createSearchPageModel(url) {
  const query = normalizeSearchParam(url.searchParams.get("q") || url.searchParams.get("terms") || "");
  const regionId = sanitizeSearchRegionId(url.searchParams.get("region") || url.searchParams.get("regionId") || "");
  const categoryId = sanitizeSearchCategoryId(url.searchParams.get("category") || url.searchParams.get("categoryIntent") || "");
  const region = SEARCH_PAGE_REGIONS[regionId] || SEARCH_PAGE_REGIONS.japan;
  const category = SEARCH_PAGE_CATEGORIES[categoryId] || SEARCH_PAGE_CATEGORIES.synthesizers;
  const queryTitle = query ? toTitleCase(query) : "";
  const title = queryTitle
    ? `${queryTitle} used ${category.singular} search in ${region.label} - Brrtz`
    : `Used gear search in ${region.label} - Brrtz`;
  const h1 = queryTitle
    ? `Search Brrtz for ${queryTitle} in the ${region.label}`
    : `Search Brrtz used gear in the ${region.label}`;
  const intro = queryTitle
    ? `Brrtz helps musicians search ${region.label} used gear sources for ${category.description} matching "${queryTitle}" and links back to original listing sources.`
    : `Brrtz helps musicians search ${region.label} used gear sources for synths, drum machines, samplers, modular gear, effects, and pro audio, then links back to original listing sources.`;
  const description = queryTitle
    ? `Search Brrtz for ${queryTitle} used ${category.singular} listings across ${region.label} source groups and national used gear marketplaces.`
    : `Search Brrtz for used synth, drum machine, sampler, modular, effects, and pro audio listings across ${region.label} source groups.`;
  const canonicalParams = new URLSearchParams();
  canonicalParams.set("region", region.id);
  canonicalParams.set("category", category.id);
  if (query) canonicalParams.set("q", query);

  return {
    query,
    region,
    category,
    title,
    h1,
    intro,
    description,
    canonical: `https://brrtz.com/search?${canonicalParams.toString()}`,
  };
}

function createSearchFallbackMarkup(model) {
  return `<noscript>
      <main class="search-fallback-page" aria-labelledby="searchFallbackTitle">
        <h1 id="searchFallbackTitle">${escapeHtml(model.h1)}</h1>
        <p>${escapeHtml(model.intro)}</p>
        <p>Region: ${escapeHtml(model.region.label)}. Category: ${escapeHtml(model.category.label)}.</p>
        <p>Brrtz is a discovery layer, not a merchant or reseller. Listings open on their original sources.</p>
      </main>
    </noscript>`;
}

function normalizeSearchParam(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 120);
}

function sanitizeSearchRegionId(regionId) {
  const normalized = String(regionId || "").trim().toLowerCase();
  return SEARCH_PAGE_REGIONS[normalized] ? normalized : "japan";
}

function sanitizeSearchCategoryId(categoryId) {
  const normalized = String(categoryId || "").trim().toLowerCase();
  return SEARCH_PAGE_CATEGORIES[normalized] ? normalized : "synthesizers";
}

function toTitleCase(value) {
  return String(value || "")
    .split(" ")
    .map((part) => {
      if (/^[A-Z0-9-]+$/.test(part)) return part;
      return part ? `${part[0].toLocaleUpperCase("en-US")}${part.slice(1)}` : part;
    })
    .join(" ");
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SEARCH_PAGE_REGIONS = {
  japan: { id: "japan", label: "Japan" },
  "bay-area": { id: "bay-area", label: "Bay Area" },
  "los-angeles": { id: "los-angeles", label: "Los Angeles" },
  "east-coast": { id: "east-coast", label: "East Coast" },
  uk: { id: "uk", label: "UK" },
};

const SEARCH_PAGE_CATEGORIES = {
  all: { id: "all", label: "All Gear", singular: "gear", description: "used gear listings" },
  synthesizers: { id: "synthesizers", label: "Synthesizers", singular: "synthesizer", description: "synthesizer listings" },
  "drum-machines": { id: "drum-machines", label: "Drum Machines", singular: "drum machine", description: "drum machine listings" },
  samplers: { id: "samplers", label: "Samplers", singular: "sampler", description: "sampler listings" },
  modular: { id: "modular", label: "Eurorack / Modular", singular: "modular synth", description: "modular and Eurorack listings" },
  "effects-pedals": { id: "effects-pedals", label: "Effects", singular: "effects unit", description: "effects and processor listings" },
  "pro-audio": { id: "pro-audio", label: "Pro Audio", singular: "pro audio item", description: "pro audio listings" },
};

function resolveStaticPathname(pathname) {
  const routeAliases = {
    "/about": "/about.html",
    "/for-agents": "/for-agents.html",
    "/regions": "/regions/index.html",
    "/sources": "/sources/index.html",
    "/search": "/index.html",
    "/settings": "/index.html",
  };

  const requestedPathname = pathname === "/" ? "/index.html" : pathname;
  if (routeAliases[requestedPathname]) return routeAliases[requestedPathname];
  if (extname(requestedPathname)) return requestedPathname;

  const htmlPathname = `${requestedPathname}.html`;
  const htmlPath = join(ROOT, normalize(htmlPathname).replace(/^(\.\.[/\\])+/, ""));
  if (htmlPath.startsWith(ROOT) && existsSync(htmlPath)) return htmlPathname;

  const indexPathname = `${requestedPathname.replace(/\/$/, "")}/index.html`;
  const indexPath = join(ROOT, normalize(indexPathname).replace(/^(\.\.[/\\])+/, ""));
  if (indexPath.startsWith(ROOT) && existsSync(indexPath)) return indexPathname;

  return requestedPathname;
}

function applyLocalBetaFavicon(html, request) {
  if (!isLocalBetaRequest(request)) return html;

  return html.replaceAll(
    /href="(\/?assets\/ICONS-site\/)b-favicon\.svg"/g,
    'href="$1b-favicon-local-beta.svg?v=orange-purple"'
  );
}

function isLocalBetaRequest(request) {
  const host = String(request.headers["x-forwarded-host"] || request.headers.host || "")
    .split(",")[0]
    .trim()
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();

  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (host.startsWith("192.168.") || host.startsWith("10.")) return true;

  const private172 = host.match(/^172\.(\d{1,2})\./);
  return Boolean(private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31);
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

async function searchMcpGear(input) {
  const params = new URLSearchParams({
    terms: input.terms.join("|"),
    region: input.region,
    categoryIntent: input.category,
    sources: input.sources.join("|"),
    excludes: input.excludes.join("|"),
  });
  if (Number.isFinite(input.maxPrice) && input.maxPrice > 0) {
    params.set("maxPrice", String(input.maxPrice));
  }

  const response = await fetch(`http://127.0.0.1:${PORT}/api/search?${params.toString()}`, {
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Brrtz search failed with HTTP ${response.status}.`);
  }
  return response.json();
}

function splitParam(value) {
  return (value || "")
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean);
}

function createSourceSearchTerms(terms) {
  const seen = new Set();
  return terms
    .map((term) => parseMatchTerm(term).value)
    .filter((term) => {
      const normalized = normalizeText(term);
      if (!normalized || seen.has(normalized)) return false;
      seen.add(normalized);
      return true;
    });
}

function createSourceSearchTermVariants(term) {
  const value = String(term || "").trim();
  if (!value) return [];

  const variants = [value];
  const compactableSeparatorPattern = /([a-zA-Z])[\s._/-]+(\d)/g;
  if (compactableSeparatorPattern.test(value)) {
    variants.push(value.replace(/([a-zA-Z])[\s._/-]+(\d)/g, "$1-$2"));
    variants.push(value.replace(/([a-zA-Z])[\s._/-]+(\d)/g, "$1$2"));
  }
  const compactModelPattern = /([a-zA-Z]+)(\d+)/g;
  if (compactModelPattern.test(value)) {
    variants.push(value.replace(/([a-zA-Z]+)(\d+)/g, "$1-$2"));
    variants.push(value.replace(/([a-zA-Z]+)(\d+)/g, "$1 $2"));
  }
  return variants;
}

function createLooseWordTerms(value) {
  return String(value || "")
    .normalize("NFKC")
    .split(/[\s/+|・,、]+/)
    .map((term) => term.trim())
    .filter((term) => {
      const normalized = normalizeText(term);
      return normalized.length >= 2 || /^\d+$/.test(normalized);
    });
}

function termMatches(searchable, term) {
  const matchTerm = parseMatchTerm(term);
  const normalized = normalizeText(matchTerm.value);
  if (!normalized) return false;

  if (matchTerm.exact) {
    return exactPhraseMatches(searchable, normalized);
  }

  if (/^[a-z0-9]+$/.test(normalized) && normalized.length <= 3) {
    return new RegExp(`(^|[^a-z0-9])${escapeRegExp(normalized)}($|[^a-z0-9])`).test(searchable);
  }

  const looseWordTerms = createLooseWordTerms(matchTerm.value);
  if (looseWordTerms.length > 1 && looseWordTerms.every((word) => termMatches(searchable, word))) {
    return true;
  }

  return searchable.includes(normalized) || flexibleSeparatorMatches(searchable, normalized);
}

function parseMatchTerm(term) {
  const value = String(term || "").trim();
  const quotePairs = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
  ];
  const quotePair = quotePairs.find(([open, close]) => value.startsWith(open) && value.endsWith(close) && value.length >= open.length + close.length + 1);

  if (!quotePair) {
    return { exact: false, value };
  }

  return {
    exact: true,
    value: value.slice(quotePair[0].length, value.length - quotePair[1].length).trim(),
  };
}

function exactPhraseMatches(searchable, normalizedPhrase) {
  const phrase = normalizedPhrase.replace(/\s+/g, " ").trim();
  if (!phrase) return false;

  const phrasePattern = createFlexiblePhrasePattern(phrase);
  const startBoundary = /^[a-z0-9]/.test(phrase) ? "(^|[^a-z0-9])" : "";
  const endBoundary = /[a-z0-9]$/.test(phrase) ? "($|[^a-z0-9])" : "";
  return new RegExp(`${startBoundary}${phrasePattern}${endBoundary}`).test(searchable);
}

function flexibleSeparatorMatches(searchable, normalizedTerm) {
  if (!/[a-z0-9][\s._/-]+[a-z0-9]/.test(normalizedTerm) && !/[a-z]+\d|\d+[a-z]/.test(normalizedTerm)) return false;

  const startBoundary = /^[a-z0-9]/.test(normalizedTerm) ? "(^|[^a-z0-9])" : "";
  const endBoundary = /[a-z0-9]$/.test(normalizedTerm) ? "($|[^a-z0-9])" : "";
  return new RegExp(`${startBoundary}${createFlexiblePhrasePattern(normalizedTerm)}${endBoundary}`).test(searchable);
}

function createFlexiblePhrasePattern(value) {
  return value
    .split(/[\s._/-]+/)
    .filter(Boolean)
    .map(escapeRegExp)
    .join("[\\s._/-]*")
    .replace(/([a-z])(\d)/gi, "$1[\\s._/-]*$2")
    .replace(/(\d)([a-z])/gi, "$1[\\s._/-]*$2");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitCategoryPath(value) {
  return (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function decodeResponseBody(response) {
  const contentType = response.headers.get("content-type") || "";
  const charset = contentType.match(/charset=([^;]+)/i)?.[1]?.trim().toLowerCase() || "utf-8";
  const body = Buffer.from(await response.arrayBuffer());

  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString("utf8");
  }
}

function splitHtmlBlocks(html, markerPattern) {
  const starts = [...html.matchAll(markerPattern)].map((match) => match.index).filter((index) => typeof index === "number");
  return starts.map((start, index) => html.slice(start, starts[index + 1] || html.length));
}

function parseYenPrice(value) {
  const text = cleanText(String(value || ""));
  const yenMatch = text.match(/(?:¥|￥)?\s*([\d,]+)\s*(?:円|¥|￥)/);
  const rawPrice = yenMatch?.[1] || text.match(/(?:¥|￥)\s*([\d,]+)/)?.[1] || "";
  return rawPrice ? Number(rawPrice.replace(/[^\d]/g, "")) : 0;
}

function normalizeRelativeUrl(value, baseUrl) {
  if (!value) return "";
  if (value.startsWith("//")) return `https:${value}`;

  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return value;
  }
}

function normalizeShopifyImage(value) {
  return String(value || "").replace("{width}", "600");
}

function normalizeShopifySizedImage(value, baseUrl) {
  return normalizeRelativeUrl(normalizeShopifyImage(value), baseUrl);
}

function matchOne(value, pattern) {
  return value.match(pattern)?.[1] || "";
}

function readAttribute(value, attributeName) {
  const escapedName = attributeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return decodeHtml(matchOne(value, new RegExp(`${escapedName}="([^"]*)"`, "i")));
}

function readAttributeFromPattern(value, pattern) {
  return decodeHtml(matchOne(value, pattern));
}

function cleanText(value) {
  return decodeHtml(value.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function cleanMarkdownText(value) {
  return decodeHtml(String(value || ""))
    .replace(/!\[[^\]]*]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtml(value) {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&yen;/g, "¥")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function normalizeUrl(value, baseUrl = DIGIMART_BASE_URL) {
  if (!value) return "";
  if (value.startsWith("//")) return `https:${value}`;
  if (value.startsWith("/")) return `${baseUrl}${value}`;
  return value;
}

function normalizeText(value) {
  return value.toLocaleLowerCase("ja-JP").normalize("NFKC");
}

function unixTimestampToIso(timestamp) {
  if (!timestamp) return "";
  return new Date(timestamp * 1000).toISOString();
}

function parseJapaneseMonthDay(value) {
  const match = String(value || "").match(/(\d{1,2})月(\d{1,2})日/);
  if (!match) return "";

  const now = new Date();
  const year = now.getFullYear();
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (!month || !day) return "";

  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function createSourcePlaceholderImage(label, color) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 540"><rect width="720" height="540" fill="${color}"/><rect x="28" y="28" width="664" height="484" rx="34" fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.28)" stroke-width="3"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle" fill="#fff" font-family="Arial, Helvetica, sans-serif" font-size="64" font-weight="800" letter-spacing="0">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
