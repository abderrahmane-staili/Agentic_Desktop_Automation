
const express = require("express");
const { chromium } = require("playwright");

const app = express();
app.use(express.json({ limit: "2mb" }));

// CONFIGURATION
const PORT = 3000;
const API_KEY = process.env.API_KEY || "change-this-secret";

const BRAVE_PATH =
  "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";

const PROFILE_PATH =
  "C:\\BraveProfiles\\youssef\\profile1";

let context = null;
let page = null;
let launchPromise = null;

// Sequential request queue
let requestQueue = Promise.resolve();

// API AUTHENTICATION
function checkApiKey(req, res, next) {
  if (req.get("x-api-key") !== API_KEY) {
    return res.status(401).json({
      success: false,
      error: "Invalid API key",
    });
  }

  next();
}

// GET OR LAUNCH BROWSER
async function getBrowserPage() {
  if (context && !context.pages().length) {
    page = await context.newPage();
    return page;
  }

  if (context && page && !page.isClosed()) {
    return page;
  }

  if (launchPromise) {
    await launchPromise;
    return page;
  }

  launchPromise = (async () => {
    context = await chromium.launchPersistentContext(
      PROFILE_PATH,
      {
        executablePath: BRAVE_PATH,
        headless: false,
        viewport: {
          width: 1366,
          height: 900,
        },
        args: ["--start-maximized"],
      }
    );

    const pages = context.pages();

    page = pages.length
      ? pages[pages.length - 1]
      : await context.newPage();

    context.on("close", () => {
      context = null;
      page = null;
      launchPromise = null;
    });

    context.on("page", (newPage) => {
      page = newPage;
    });
  })();

  try {
    await launchPromise;
    return page;
  } catch (error) {
    context = null;
    page = null;
    launchPromise = null;
    throw error;
  }
}

// ALWAYS GET CURRENT ACTIVE PAGE
async function getCurrentPage() {
  if (!context || context.pages().length === 0) {
    return await getBrowserPage();
  }

  const pages = context.pages().filter(
    (p) => !p.isClosed()
  );

  if (!pages.length) {
    page = await context.newPage();
  } else if (!page || page.isClosed() || !pages.includes(page)) {
    page = pages[pages.length - 1];
  }

  return page;
}

// PAGE STABILITY
async function waitForPage(page, timeout = 4000) {
  if (page.isClosed()) {
    throw new Error("Browser page is closed");
  }

  try {
    await page.waitForLoadState("domcontentloaded", {
      timeout,
    });
  } catch (error) {
    // Timeout is acceptable for SPA pages.
    if (page.isClosed()) {
      throw new Error("Browser page closed during navigation");
    }
  }
}

// RETRY ONLY SAFE READ OPERATIONS
async function retryRead(operation, maxRetries = 2) {
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const currentPage = await getCurrentPage();
      return await operation(currentPage);
    } catch (error) {
      lastError = error;

      const transient =
        /execution context was destroyed|most likely because of a navigation|frame was detached|target closed/i.test(
          error.message
        );

      if (!transient || attempt === maxRetries) {
        throw error;
      }

      const currentPage = await getCurrentPage();

      await waitForPage(currentPage, 3000);

      await currentPage.waitForTimeout(300);
    }
  }

  throw lastError;
}

// BROWSER ACTIONS
async function runAction(action) {
  if (
    !action ||
    typeof action !== "object" ||
    typeof action.type !== "string"
  ) {
    throw new Error("Invalid browser action");
  }

  const timeout = Math.min(
    Math.max(Number(action.timeout) || 15000, 1000),
    60000
  );

  switch (action.type) {

    // NAVIGATE
    case "navigate": {
      const url = new URL(action.url);

      if (!["http:", "https:"].includes(url.protocol)) {
        throw new Error("Only HTTP and HTTPS URLs are allowed");
      }

      const currentPage = await getCurrentPage();

      await currentPage.goto(url.toString(), {
        waitUntil: action.waitUntil || "domcontentloaded",
        timeout,
      });

      page = currentPage;

      return {
        url: currentPage.url(),
        title: await currentPage.title(),
      };
    }

    // CLICK
    case "click": {
      const currentPage = await getCurrentPage();

      await currentPage
        .locator(action.selector)
        .first()
        .click({ timeout });

      // Allow navigation to settle without waiting for networkidle.
      await waitForPage(currentPage, 4000).catch(() => {});

      const activePage = await getCurrentPage();

      return {
        clicked: action.selector,
        url: activePage.url(),
        title: await activePage.title().catch(() => ""),
      };
    }

    // FILL
    case "fill": {
      const currentPage = await getCurrentPage();

      await currentPage
        .locator(action.selector)
        .first()
        .fill(String(action.value ?? ""), { timeout });

      return {
        filled: action.selector,
      };
    }

    // SELECT
    case "select": {
      const currentPage = await getCurrentPage();

      await currentPage
        .locator(action.selector)
        .first()
        .selectOption(String(action.value), { timeout });

      return {
        selected: action.selector,
        value: action.value,
      };
    }

    // WAIT
    case "wait": {
      const currentPage = await getCurrentPage();

      const ms = Math.min(
        Math.max(Number(action.ms) || 1000, 0),
        30000
      );

      await currentPage.waitForTimeout(ms);

      return { waited: ms };
    }

    // WAIT FOR ELEMENT
    case "waitFor": {
      const currentPage = await getCurrentPage();

      await currentPage
        .locator(action.selector)
        .first()
        .waitFor({
          state: action.state || "visible",
          timeout,
        });

      return {
        found: action.selector,
      };
    }

    // EXTRACT
    case "extract": {
      return await retryRead(async (currentPage) => {
        const maxElements = Math.min(
          Math.max(Number(action.limit) || 30, 1),
          100
        );

        const elements = await currentPage
          .locator(action.selector)
          .evaluateAll(
            (nodes, limit) =>
              nodes.slice(0, limit).map((node) => ({
                text: (
                  node.innerText ||
                  node.textContent ||
                  ""
                ).trim().slice(0, 500),

                href: node.href || null,

                value:
                  "value" in node
                    ? String(node.value).slice(0, 200)
                    : null,
              })),
            maxElements
          );

        return {
          totalReturned: elements.length,
          elements,
        };
      });
    }

    // PAGE INFO
    case "pageInfo": {
      return await retryRead(async (currentPage) => ({
        url: currentPage.url(),
        title: await currentPage.title(),
      }));
    }

    // SCREENSHOT
    case "screenshot": {
      const currentPage = await getCurrentPage();

      const image = await currentPage.screenshot({
        fullPage: false,
        type: "jpeg",
        quality: 50,
        timeout,
      });

      return {
        screenshotBase64: image.toString("base64"),
      };
    }

    // BACK
    case "back": {
      const currentPage = await getCurrentPage();

      await currentPage.goBack({
        waitUntil: "domcontentloaded",
        timeout,
      });

      return {
        url: currentPage.url(),
        title: await currentPage.title(),
      };
    }

    // RELOAD
    case "reload": {
      const currentPage = await getCurrentPage();

      await currentPage.reload({
        waitUntil: "domcontentloaded",
        timeout,
      });

      return {
        url: currentPage.url(),
        title: await currentPage.title(),
      };
    }

    default:
      throw new Error(
        `Unsupported action type: ${action.type}`
      );
  }
}

// HEALTH CHECK
app.get("/health", (req, res) => {
  res.json({
    success: true,
    service: "Brave Browser Automation",
    browser: "Brave",
    profile: "Profile 1",
    port: PORT,
    browserOpen: Boolean(context),
  });
});

// EXECUTE ACTIONS
app.post("/execute", checkApiKey, (req, res) => {
  const job = async () => {
    const actions = req.body?.actions;

    if (!Array.isArray(actions) || actions.length === 0) {
      return {
        status: 400,
        body: {
          success: false,
          error: "Send a non-empty actions array",
        },
      };
    }

    if (actions.length > 30) {
      return {
        status: 400,
        body: {
          success: false,
          error: "Maximum 30 actions per request",
        },
      };
    }

    try {
      await getBrowserPage();

      const results = [];

      for (const action of actions) {
        results.push({
          action: action.type,
          result: await runAction(action),
        });
      }

      return {
        status: 200,
        body: {
          success: true,
          profile: "Profile 1",
          results,
        },
      };

    } catch (error) {
      return {
        status: 500,
        body: {
          success: false,
          error: error.message,
        },
      };
    }
  };

  const task = requestQueue.then(job, job);

  // Keep queue alive even if a request fails.
  requestQueue = task.then(
    () => undefined,
    () => undefined
  );

  task.then(({ status, body }) => {
    if (!res.headersSent) {
      res.status(status).json(body);
    }
  }).catch((error) => {
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  });
});

// CLOSE BROWSER
app.post("/close", checkApiKey, async (req, res) => {
  try {
    if (context) {
      const oldContext = context;

      context = null;
      page = null;
      launchPromise = null;

      await oldContext.close();
    }

    res.json({
      success: true,
      message: "Brave Profile 1 closed",
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// START SERVER
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Browser server running on port ${PORT}`);
  console.log("Using Brave Profile 1 only.");
});
