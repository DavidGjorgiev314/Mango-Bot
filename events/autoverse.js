const axios = require('axios');
const cheerio = require('cheerio');
const { execFile } = require('child_process');
const { EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');

const lastMessageFile = path.join(__dirname, '../data/last-votd-message.json');

function loadLastMessages() {
  try {
    return JSON.parse(fs.readFileSync(lastMessageFile, 'utf8'));
  } catch {
    return {};
  }
}

function saveLastVerseMessage(channelId, messageId) {
  const data = loadLastMessages();
  data[channelId] = messageId;
  fs.writeFileSync(lastMessageFile, JSON.stringify(data, null, 2));
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const JINA_READER = 'https://r.jina.ai/';

function fetchWithCurl(url, { headers = [], maxTime = 25, userAgent = BROWSER_UA } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-sS', '-L', '--compressed', '--max-time', String(maxTime), '-f'];
    if (userAgent) args.push('-A', userAgent);
    for (const header of headers) args.push('-H', header);
    args.push(url);

    execFile(
      'curl',
      args,
      { maxBuffer: 30 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr && stderr.trim()) || err.message));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function fetchWithAxios(url, headers = {}, userAgent = BROWSER_UA) {
  const requestHeaders = { 'Accept-Language': 'en-US,en;q=0.9', ...headers };
  if (userAgent) requestHeaders['User-Agent'] = userAgent;

  const response = await axios.get(url, { timeout: 30000, headers: requestHeaders });
  return response.data;
}

// bible.com returns 403 to many datacenter IPs and to Node's TLS fingerprint.
// Try direct first (works where allowed), then route through Jina Reader, which
// fetches server-side and returns the same HTML our parser expects.
// Note: Jina Reader itself 403s requests that carry a browser User-Agent, so the
// Jina attempts intentionally leave the UA unset (curl/axios defaults are fine).
async function fetchVersePage(url) {
  const attempts = [
    ['direct (curl)', () => fetchWithCurl(url)],
    [
      'Jina Reader (curl)',
      () =>
        fetchWithCurl(`${JINA_READER}${url}`, {
          headers: ['X-Return-Format: html', 'X-No-Cache: true'],
          maxTime: 45,
          userAgent: null,
        }),
    ],
    ['direct (axios)', () => fetchWithAxios(url)],
    [
      'Jina Reader (axios)',
      () =>
        fetchWithAxios(
          `${JINA_READER}${url}`,
          { 'X-Return-Format': 'html', 'X-No-Cache': 'true' },
          null
        ),
    ],
  ];

  let lastError;
  for (const [label, attempt] of attempts) {
    try {
      const html = await attempt();
      if (html && html.length > 1000) return html;
      lastError = new Error(`${label} returned an empty or partial response`);
      console.warn(`VOTD: ${label} returned an empty or partial response.`);
    } catch (err) {
      lastError = err;
      console.warn(`VOTD: ${label} fetch failed (${err.message}).`);
    }
  }

  throw lastError || new Error('all VOTD fetch strategies failed');
}

async function parseVerse(url) {
  const html = await fetchVersePage(url);
  const $ = cheerio.load(html);

  const meta = (name) =>
    $(`meta[property="${name}"]`).attr('content') ||
    $(`meta[name="${name}"]`).attr('content');

  let verseReference = $('p[style*="--reference-length"]').first().text().trim();
  let verseText = $('p.font-source-serif').first().text().trim();

  if (!verseReference || !verseText) {
    const desc = meta('og:description') || '';
    const match = desc.match(/^(.+?\d+:\d+(?:\s*[-–,]\s*\d+)?)\s+(.+)$/);
    if (match) {
      verseReference = verseReference || match[1].trim();
      verseText = verseText || match[2].trim();
    }
  }

  if (!verseReference || !verseText) return null;

  let imageUrl = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const raw = JSON.parse($(el).html());
      for (const data of Array.isArray(raw) ? raw : [raw]) {
        const image =
          data?.image &&
          (typeof data.image === 'string' ? data.image : data.image.url);
        if (image) {
          imageUrl = image;
          return false;
        }
      }
    } catch {
      // ignore malformed JSON-LD blocks
    }
  });
  imageUrl = imageUrl || meta('og:image') || meta('twitter:image');

  return { verseReference, verseText, imageUrl };
}

async function getVerseOfTheDay(counter) {
  try {
    const verse = await parseVerse('https://www.bible.com/verse-of-the-day');
    if (!verse) {
      console.error('VOTD: could not parse reference/text from page.');
      return null;
    }

    const embed = new EmbedBuilder()
      .setTitle(`:cross: Bible Verse of the Day (#${counter}) :cross:`)
      .setDescription(`📖 **${verse.verseReference}**\n${verse.verseText}`)
      .setColor('Random')
      .setFooter({
        text: 'Read your Bible! Verse fetched from Bible.com',
        iconURL: 'https://m.media-amazon.com/images/I/61zcsYskdhL.png',
      });

    if (verse.imageUrl) {
      embed.setImage(verse.imageUrl);
    }

    return embed;
  } catch (error) {
    console.error('Error fetching or parsing the verse:', error.message);
    return null;
  }
}

async function sendVerseOfTheDayToChannel(channel, counter) {
  try {
    const embed = await getVerseOfTheDay(counter);

    if (!embed) {
      console.error('Failed to fetch or build the verse embed.');
      return false;
    }

    const read_button = new ButtonBuilder()
      .setCustomId('daily_embed_xp')
      .setLabel('Read')
      .setEmoji('📖')
      .setStyle(ButtonStyle.Success);

    const translate_button = new ButtonBuilder()
      .setCustomId('translate')
      .setLabel(`Translate`)
      .setEmoji('🇲🇰')
      .setStyle(ButtonStyle.Secondary);

    const reflect_button = new ButtonBuilder()
      .setCustomId('reflect')
      .setLabel(`Reflect`)
      .setEmoji('✍️')
      .setStyle(ButtonStyle.Primary);

    const row = new ActionRowBuilder().addComponents(
      read_button,
      reflect_button,
      translate_button
    );

    const message = await channel.send({
      embeds: [embed],
      components: [row],
    });

    saveLastVerseMessage(channel.id, message.id);

    console.log(`Verse of the Day embed #${counter} sent.`);
    return true;
  } catch (error) {
    console.error('Error sending embed:', error);
    return false;
  }
}

module.exports = {
  sendVerseOfTheDayToChannel,
  getVerseOfTheDay,
  parseVerse
};