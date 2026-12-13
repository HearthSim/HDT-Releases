const fs = require("fs");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const repo = "HDT-Releases";
const assetsDir = `${__dirname}/../tmp_asset_downloads`;
const feedFileName = "releases.win.json";
// one more than Velopack's MaximumDeltasBeforeFallback (10), so clients further behind than the merged deltas
// see too many deltas and download the full package, instead of deltas that can't apply to their version
const feedReleaseCount = 11;

const tagName = process.argv[2];

if (!tagName) {
	console.error("Missing tag name argument");
	process.exit(1);
}

if (!/^v\d+\.\d+\.\d+$/.test(tagName)) {
	console.error("Invalid tag name");
	process.exit(1);
}

if (!fs.existsSync(assetsDir)) {
	fs.mkdirSync(assetsDir);
}

async function fetchGitHub(path) {
	const res = await fetch(`https://api.github.com/repos/HearthSim/${repo}${path}`, {
		headers: {
			"User-Agent": "request",
			...(process.env.GITHUB_TOKEN && {
				Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
			}),
		},
	});
	if (!res.ok) {
		throw new Error(`Failed to fetch ${path}: HTTP ${res.status} ${await res.text()}`);
	}
	return res.json();
}

async function fetchFeedReleases(latestRelease) {
	const releases = await fetchGitHub(`/releases?per_page=${feedReleaseCount}`);
	const olderReleases = releases.filter(
		(release) => !release.draft && !release.prerelease && release.id !== latestRelease.id
	);
	return [latestRelease, ...olderReleases].slice(0, feedReleaseCount);
}

async function fetchAsset(release, file) {
	const asset = release.assets.find((asset) => asset.name === file);
	if (!asset) {
		return null;
	}
	const res = await fetch(asset.browser_download_url, {
		headers: { "User-Agent": "request" },
	});
	if (!res.ok) {
		throw new Error(
			`Failed to download ${file} from ${release.tag_name}: HTTP ${res.status}`
		);
	}
	return res;
}

async function downloadFile(release, file, { optional = false } = {}) {
	console.log(`Downloading ${file} from ${release.tag_name}...`);
	const res = await fetchAsset(release, file);
	if (!res) {
		if (optional) {
			console.log(`Skipping ${file} (not found)`);
			return false;
		}
		throw new Error(`Failed to download ${file}: not found in ${release.tag_name}`);
	}
	await pipeline(
		Readable.fromWeb(res.body),
		fs.createWriteStream(`${assetsDir}/${file}`)
	);
	return true;
}

async function fetchFeed(release) {
	const res = await fetchAsset(release, feedFileName);
	if (!res) {
		return null;
	}
	return JSON.parse((await res.text()).replace(/^﻿/, ""));
}

// the mirror serves a single feed, so it has to carry the deltas of earlier releases for clients that skipped one
async function mergeFeeds(latestRelease, releases) {
	const assets = new Map();
	for (const release of releases) {
		const feed = await fetchFeed(release);
		if (!feed) {
			if (release === latestRelease) {
				throw new Error(
					`Failed to download ${feedFileName}: not found in ${release.tag_name}`
				);
			}
			console.log(`Skipping ${release.tag_name} (no ${feedFileName})`);
			continue;
		}
		for (const asset of feed.Assets) {
			if (!assets.has(asset.FileName)) {
				assets.set(asset.FileName, asset);
			}
		}
	}
	if (!assets.size) {
		throw new Error(`Refusing to write ${feedFileName} without assets`);
	}
	return assets;
}

async function downloadDeltas(assets, releases) {
	const deltas = [...assets.values()].filter((asset) => asset.Type === "Delta");
	for (const { FileName: file } of deltas) {
		// a feed may list deltas that were uploaded to another release
		const release = releases.find((release) =>
			release.assets.some((asset) => asset.name === file)
		);
		const downloaded =
			release && (await downloadFile(release, file, { optional: true }));
		if (!downloaded) {
			console.log(`Dropping ${file} from ${feedFileName} (not found)`);
			assets.delete(file);
		}
	}
}

async function run() {
	console.log(`Verifying ${tagName} matches latest release...`);
	const latestRelease = await fetchGitHub("/releases/latest");
	if (latestRelease.tag_name !== tagName) {
		throw new Error(
			`Latest release (${latestRelease.tag_name}) does not match ${tagName}`
		);
	}

	const version = tagName.slice(1);
	const releases = await fetchFeedReleases(latestRelease);
	const assets = await mergeFeeds(latestRelease, releases);
	// legacy feed for Squirrel clients migrating to Velopack
	await downloadFile(latestRelease, "RELEASES");
	await downloadFile(latestRelease, "HDT-Installer.exe");
	await downloadDeltas(assets, releases);
	await downloadFile(latestRelease, `HearthstoneDeckTracker-${version}-full.nupkg`);

	console.log(`Writing ${feedFileName} with ${assets.size} assets...`);
	fs.writeFileSync(
		`${assetsDir}/${feedFileName}`,
		JSON.stringify({ Assets: [...assets.values()] })
	);
	console.log("Done.");
}

run().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
