const IG_INFO_API_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 9; GM1903 Build/PKQ1.190110.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/75.0.3770.143 Mobile Safari/537.36 Instagram 103.1.0.15.119 Android (28/9; 420dpi; 1080x2260; OnePlus; GM1903; OnePlus7; qcom; sv_SE; 164094539)";

const CONTEXT_MENU_ID = "parent";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    title: "IG Profile Viewer",
    id: CONTEXT_MENU_ID,
  });
});

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error("No active tab found.");
  return tab;
}

async function showProfilePicture(tab, { download }) {
  if (tab.url.includes("instagram.com")) {
    await handleInstagram(tab, { download });
  } else if (tab.url.includes("tiktok.com")) {
    await handleTiktok(tab.url, { download });
  }
}

//MARK:OneClick
chrome.action.onClicked.addListener(async () => {
  try {
    const tab = await getCurrentTab();
    console.log(`download: ${tab.url}`);
    await showProfilePicture(tab, { download: true });
  } catch (error) {
    console.warn("error:onClicked:", error);
  }
});

//MARK:Context menu
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) {
    console.warn("error:contextMenus-onClicked");
    return;
  }
  try {
    if (!tab?.url) {
      console.warn("Tab or URL is undefined");
      return;
    }
    await showProfilePicture(tab, { download: false });
  } catch (error) {
    console.warn("error:genericOnClick:", error);
  }
});

function overrideInstagramApiUserAgent(userAgent) {
  return chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1],
    addRules: [
      {
        id: 1,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "User-Agent", operation: "set", value: userAgent },
          ],
        },
        condition: {
          urlFilter: "https://i.instagram.com/api/v1/users/*",
          resourceTypes: [
            "main_frame",
            "script",
            "sub_frame",
            "xmlhttprequest",
          ],
        },
      },
    ],
  });
}

//MARK:Instagram
async function handleInstagram(tab, { download }) {
  const username = parseInstagramUsername(tab.url);
  const profile = await getInstagramProfileFromPage(username, tab.id);
  const imageUrl = await resolveInstagramImageUrl(profile, tab.id);

  if (!imageUrl) {
    console.warn(
      "[IG] could not resolve image url; profile:",
      JSON.stringify(profile),
    );
    throw new Error("Could not resolve Instagram profile picture URL");
  }

  if (download) {
    chrome.downloads.download({
      url: imageUrl,
      filename: `${profile.username || username}.jpg`,
      saveAs: false,
    });
  } else {
    chrome.tabs.create({ url: imageUrl });
  }
}

const IG_NON_PROFILE_PATHS = new Set([
  "p",
  "reel",
  "reels",
  "tv",
  "stories",
  "explore",
  "direct",
  "accounts",
  "about",
  "legal",
  "developer",
  "web",
  "api",
  "challenge",
]);

function parseInstagramUsername(link) {
  const { hostname, pathname } = new URL(link);
  if (!/(^|\.)instagram\.com$/.test(hostname))
    throw new Error(`Not an Instagram URL: ${link}`);
  const [first, second] = pathname.split("/").filter(Boolean);
  const isStory = first === "stories";
  const candidate = isStory ? second : first;
  const isRoute = !isStory && IG_NON_PROFILE_PATHS.has(candidate?.toLowerCase());
  if (!candidate || isRoute || !/^[A-Za-z0-9_.]{1,30}$/.test(candidate)) {
    throw new Error(
      `Open an Instagram profile page first (could not get a username from: ${link})`,
    );
  }
  return candidate;
}

// IG retired web_profile_info (404 for every user), so read the id from the profile page.
// Fetched fresh rather than read from the DOM, which goes stale after in-app navigation.
async function getInstagramProfileFromPage(username, tabId) {
  if (!tabId) throw new Error("No tab id for IG profile lookup");
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [{ username }],
    func: async ({ username }) => {
      const res = await fetch(`/${encodeURIComponent(username)}/`, {
        credentials: "include",
      });
      if (!res.ok) return { error: `profile page HTTP ${res.status}` };
      const html = await res.text();
      const id = html.match(/"profile_id":"?(\d+)"?/)?.[1];
      const escapedOgImage = html.match(
        /<meta property="og:image" content="([^"]+)"/,
      )?.[1];
      const pic = escapedOgImage
        ? new DOMParser().parseFromString(escapedOgImage, "text/html")
            .documentElement.textContent
        : undefined;
      return { id, pic };
    },
  });
  if (!result) throw new Error("IG profile lookup: no result from tab");
  if (result.error) throw new Error(`IG profile lookup: ${result.error}`);
  if (!result.id)
    throw new Error(`IG profile lookup: no user id for "${username}"`);
  return { id: result.id, username, profile_pic_url: result.pic };
}

async function resolveInstagramImageUrl(profile, tabId) {
  const sourcesBestFirst = [
    ["GraphQL", () => getInstagramHDViaGraphQL(profile, tabId)],
    [
      "/info/",
      async () =>
        (await getInstagramUserInfo(profile.id))?.hd_profile_pic_url_info?.url,
    ],
  ];
  for (const [name, getUrl] of sourcesBestFirst) {
    try {
      const url = await getUrl();
      if (url) return url;
    } catch (error) {
      console.warn(`[IG] ${name} lookup failed, falling back:`, error);
    }
  }
  return profile.profile_pic_url;
}

async function getInstagramUserInfo(userId) {
  await overrideInstagramApiUserAgent(IG_INFO_API_USER_AGENT);
  const url = `https://i.instagram.com/api/v1/users/${userId}/info/`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`IG user info failed: ${res.status}`);
  const out = await res.json();
  return out.user;
}

// Meta rotates this on web redeploys; when it breaks, the /info/ fallback takes over.
const IG_PROFILE_QUERY_DOC_ID = "26672929172408668";

// Needs an IG login. Runs in the tab: from the service worker IG rejects it (error 1357004).
async function getInstagramHDViaGraphQL(profile, tabId) {
  if (!tabId) throw new Error("No tab id for IG GraphQL request");
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [{ docId: IG_PROFILE_QUERY_DOC_ID, userId: String(profile.id) }],
    func: async ({ docId, userId }) => {
      let inlineScripts = "";
      for (const s of document.scripts) inlineScripts += s.textContent;
      const pick = (re) => inlineScripts.match(re)?.[1];

      const fbDtsg = pick(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/);
      const lsd = pick(/"LSD",\[\],\{"token":"([^"]+)"/);
      const csrftoken = document.cookie.match(/csrftoken=([^;]+)/)?.[1];
      if (!fbDtsg || !lsd || !csrftoken) {
        return {
          error: "missing tokens",
          hasDtsg: !!fbDtsg,
          hasLsd: !!lsd,
          hasCsrf: !!csrftoken,
        };
      }

      let dtsgCharCodeSum = 0;
      for (const ch of fbDtsg) dtsgCharCodeSum += ch.charCodeAt(0);

      const body = new URLSearchParams({
        av: "17841406999930309",
        __a: "1",
        __comet_req: "7",
        fb_dtsg: fbDtsg,
        jazoest: `2${dtsgCharCodeSum}`,
        lsd,
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: "PolarisProfilePageContentQuery",
        variables: JSON.stringify({
          enable_integrity_filters: true,
          id: userId,
          __relay_internal__pv__PolarisCannesGuardianExperienceEnabledrelayprovider: true,
          __relay_internal__pv__PolarisCASB976ProfileEnabledrelayprovider: false,
          __relay_internal__pv__PolarisWebSchoolsEnabledrelayprovider: false,
          __relay_internal__pv__PolarisRepostsConsumptionEnabledrelayprovider: false,
        }),
        server_timestamps: "true",
        doc_id: docId,
      });

      const pageVersionParams = [
        [
          "__rev",
          /"(?:__spin_r|spin_r|server_revision|client_revision)":(\d+)/,
        ],
        [
          "__spin_r",
          /"(?:__spin_r|spin_r|server_revision|client_revision)":(\d+)/,
        ],
        ["__spin_b", /"(?:__spin_b|spin_b)":"([^"]+)"/],
        ["__spin_t", /"(?:__spin_t|spin_t)":(\d+)/],
        ["__hs", /"(?:__hs|haste_session)":"([^"]+)"/],
        ["__hsi", /"(?:__hsi|hsi)":"?(\d+)"?/],
      ];
      for (const [key, re] of pageVersionParams) {
        const value = pick(re);
        if (value) body.set(key, value);
      }

      const res = await fetch("/api/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-fb-friendly-name": "PolarisProfilePageContentQuery",
          "x-fb-lsd": lsd,
          "x-csrftoken": csrftoken,
          "x-ig-app-id": "936619743392459",
          "x-asbd-id": "359341",
        },
        body: body.toString(),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return {
          error: "bad json",
          status: res.status,
          snippet: text.slice(0, 200),
        };
      }
      const url = json?.data?.user?.hd_profile_pic_url_info?.url;
      if (url) return { url };
      return {
        error: "no url",
        igError: json?.error,
        igSummary: json?.errorSummary,
      };
    },
  });

  if (result?.url) return result.url;
  throw new Error(`IG GraphQL: ${JSON.stringify(result)}`);
}

//MARK:Tiktok
async function handleTiktok(url, { download }) {
  const username = parseTiktokUsername(url);
  const pictureUrl = await getTiktokProfilePictureUrl(username);

  if (download) {
    chrome.downloads.download({
      url: pictureUrl,
      filename: `${username.replace(/[^a-zA-Z0-9_-]/g, "")}.jpg`,
      saveAs: false,
    });
  } else {
    chrome.tabs.create({ url: pictureUrl });
  }
}

function parseTiktokUsername(link) {
  const match = link.match(/(?<=tiktok\.com\/)@[a-zA-Z0-9.]*/);
  if (!match) throw new Error(`Could not parse TikTok username from: ${link}`);
  console.log("TikTok Username: " + match[0]);
  return match[0];
}

async function getTiktokProfilePictureUrl(username) {
  const res = await fetch(`https://www.tiktok.com/${username}`);
  if (!res.ok) throw new Error(`TikTok page fetch failed: ${res.status}`);
  const html = await res.text();

  const match = html.match(/(?<=avatarLarger":").+?(?=","avatarMedium)/);
  if (!match) throw new Error("Could not find TikTok avatar in page HTML");

  const pictureUrl = decodeURIComponent(JSON.parse(`"${match[0]}"`));
  console.log(pictureUrl);
  return pictureUrl;
}
