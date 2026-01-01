import { Hono } from 'hono';
import * as cheerio from 'cheerio';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';

const app = new Hono();

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

// Cache for station data
let stationCache: Map<
  string,
  { code: string; name: string }
> | null = null;
let loadingPromise: Promise<Map<string, { code: string; name: string }>> | null =
  null;

// Cache for services (date+stationCode+time -> services)
const servicesCache = new Map<string, ServiceInfo[]>();
const SERVICES_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ============ HELPERS ============
function getTodayDate(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isStationCode(input: string): boolean {
  return /^[A-Z]{2,4}$/.test(input.trim().toUpperCase());
}

async function ensureStationCodesLoaded(): Promise<
  Map<string, { code: string; name: string }>
> {
  if (stationCache) {
    return stationCache;
  }

  if (loadingPromise) {
    return loadingPromise;
  }

  loadingPromise = (async () => {
    console.log('[StationCodes] Fetching station data from API...');

    try {
      const response = await fetch(
        'https://www.realtimetrains.co.uk/php/ajax_search.php?type=stations',
        {
          headers: {
            'User-Agent': USER_AGENT,
          },
        }
      );

      if (!response.ok) {
        throw new Error(`API returned ${response.status}`);
      }

      const stationsData: Array<{ description: string; crs: string }> =
        await response.json();

      stationCache = new Map();

      if (Array.isArray(stationsData)) {
        stationsData.forEach((station) => {
          const code = station.crs?.toUpperCase();
          const name = station.description;

          if (code && name) {
            stationCache!.set(code.toLowerCase(), { code, name });
            stationCache!.set(name.toLowerCase(), { code, name });
          }
        });
      }

      console.log(
        `[StationCodes] Loaded ${stationsData.length} stations`
      );
      return stationCache;
    } catch (error) {
      console.error('[StationCodes] Error loading:', error);
      stationCache = new Map();
      return stationCache;
    } finally {
      loadingPromise = null;
    }
  })();

  return loadingPromise;
}

async function getStationCode(nameOrCode: string): Promise<string> {
  const input = nameOrCode.trim();
  const upper = input.toUpperCase();

  if (isStationCode(input)) {
    return upper;
  }

  const stations = await ensureStationCodesLoaded();
  const lower = input.toLowerCase();

  const exactMatch = stations.get(lower);
  if (exactMatch) {
    return exactMatch.code;
  }

  for (const [, station] of stations) {
    if (
      station.name.toLowerCase().includes(lower) ||
      lower.includes(station.name.toLowerCase())
    ) {
      return station.code;
    }
  }

  throw new Error(`Unknown station: "${nameOrCode}"`);
}

async function getStationName(code: string): Promise<string | null> {
  const stations = await ensureStationCodesLoaded();
  const station = stations.get(code.toLowerCase());
  return station ? station.name : null;
}

// ============ VALIDATORS ============
const ListServicesSchema = z.object({
  stationCodeOrName: z.string().min(1, 'Station code or name required'),
  date: z.string().optional(),
  fromTime: z.string().optional(),
});

const FindServiceSchema = z.object({
  stationCodeOrName: z.string().min(1, 'Station code or name required'),
  date: z.string().optional(),
  time: z.string().min(1, 'Time required'),
  destinationCodeOrName: z.string().optional(),
});

const GetTrainSchema = z.object({
  stationCodeOrName: z.string().min(1, 'Station code or name required'),
  date: z.string().optional(),
  time: z.string().min(1, 'Time required'),
  destinationCodeOrName: z
    .string()
    .min(1, 'Destination code or name required'),
});

const GetDetailedSchema = z.object({
  stationCodeOrName: z.string().min(1, 'Station code or name required'),
  date: z.string().optional(),
  time: z.string().min(1, 'Time required'),
  destinationCodeOrName: z
    .string()
    .min(1, 'Destination code or name required'),
  includeTimes: z.boolean().optional().default(true),
  includeNonStops: z.boolean().optional().default(false),
});

// ============ TYPES ============
interface TrainResponse {
  stationCode: string;
  stationName: string;
  date: string;
  time: string;
  destination: string;
  unitNumbers: string[];
  urls: {
    simple: string;
    detailed: string;
  };
}

interface ServiceInfo {
  time: string;
  destination: string;
  href: string;
}

interface Stop {
  code?: string;
  name: string;
  platform?: string;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  realtimeArrival?: string;
  realtimeDeparture?: string;
  isStop: boolean;
}

interface DetailedTrainResponse {
  stationCode: string;
  stationName: string;
  date: string;
  time: string;
  destination: string;
  unitNumbers: string[];
  operator: string;
  carriages: number;
  stops: Stop[];
  urls: {
    simple: string;
    detailed: string;
  };
}

// ============ FETCH & PARSE HELPERS ============
async function fetchPage(url: string): Promise<string> {
  console.log(`[Fetch] ${url}`);
  const response = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
    },
  });

  if (!response.ok) {
    throw new Error(
      `Failed to fetch ${url}: ${response.status} ${response.statusText}`
    );
  }

  return response.text();
}

function formatDateForUrl(date?: string): string {
  const dateToUse = date || getTodayDate();

  if (/^\d{4}-\d{2}-\d{2}$/.test(dateToUse)) {
    return dateToUse;
  }

  const parsed = new Date(dateToUse);
  if (isNaN(parsed.getTime())) {
    throw new Error('Invalid date format. Use YYYY-MM-DD');
  }

  return parsed.toISOString().split('T')[0];
}

function getCacheKey(stationCode: string, date: string, time?: string): string {
  return `${stationCode}:${date}:${time || 'all'}`;
}

async function listServices(
  stationCode: string,
  date?: string,
  fromTime?: string
): Promise<ServiceInfo[]> {
  const formattedDate = formatDateForUrl(date);
  const cacheKey = getCacheKey(stationCode, formattedDate, fromTime);

  // Check cache
  if (servicesCache.has(cacheKey)) {
    console.log(`[Cache HIT] ${cacheKey}`);
    return servicesCache.get(cacheKey)!;
  }

  let url = `https://www.realtimetrains.co.uk/search/simple/gb-nr:${stationCode}/${formattedDate}`;

  if (fromTime) {
    url += `/${fromTime}`;
  }

  try {
    const html = await fetchPage(url);
    const $ = cheerio.load(html);

    const services: ServiceInfo[] = [];
    const allServices = $('a.service');

    console.log(`[Parse] Found ${allServices.length} service links`);

    allServices.each((index, element) => {
      const $service = $(element);
      const isTicketUpsell = $service.hasClass('ticket-upsell');

      if (isTicketUpsell) {
        return;
      }

      const timeElement = $service.find('.time');
      const locationSpan = $service.find('.location > span').first();
      const href = $service.attr('href');

      const time = timeElement.text().trim();
      const destination = locationSpan.text().trim();

      if (time && destination && href) {
        services.push({
          time,
          destination,
          href,
        });
      }
    });

    // Cache the result
    servicesCache.set(cacheKey, services);
    console.log(`[Cache SET] ${cacheKey} (${services.length} services)`);

    return services;
  } catch (error) {
    console.error('[Error] listServices:', error);
    throw error;
  }
}

async function findServiceHref(
  stationCode: string,
  time: string,
  destination?: string,
  date?: string
): Promise<string> {
  const formattedDate = formatDateForUrl(date);
  
  // Pass time to listServices to get URL with time parameter
  const services = await listServices(stationCode, formattedDate, time);

  if (services.length === 0) {
    throw new Error(
      `No services found from ${stationCode} on ${formattedDate} at ${time}`
    );
  }

  if (!destination) {
    const matchedService = services.find((service) => service.time === time);

    if (!matchedService) {
      const availableTimes = services
        .map((s) => s.time)
        .filter((t, index, self) => self.indexOf(t) === index)
        .join(', ');
      throw new Error(
        `No service at ${time}. Available times: ${availableTimes}`
      );
    }

    return matchedService.href;
  }

  const normalizedDestination = destination.toLowerCase().trim();

  const matchedService = services.find(
    (service) =>
      service.time === time &&
      service.destination.toLowerCase() === normalizedDestination
  );

  if (!matchedService) {
    const availableServices = services
      .filter((s) => s.time === time)
      .map((s) => `${s.time} → ${s.destination}`)
      .join(', ');
    throw new Error(
      `Service not found for time ${time}. Available: ${availableServices}`
    );
  }

  return matchedService.href;
}

async function getDetailedUrl(simpleUrl: string): Promise<string> {
  const fullUrl = simpleUrl.startsWith('http') ?
      simpleUrl
    : `https://www.realtimetrains.co.uk${simpleUrl}`;

  const html = await fetchPage(fullUrl);
  const $ = cheerio.load(html);

  const detailedLink = $('a.button.secondary.hollow').attr('href');

  if (!detailedLink) {
    throw new Error('Could not find detailed version link');
  }

  const baseUrl = 'https://www.realtimetrains.co.uk';
  return detailedLink.startsWith('/') ?
      `${baseUrl}${detailedLink}`
    : detailedLink;
}

async function extractUnitNumbers(
  detailedUrl: string
): Promise<string[]> {
  const html = await fetchPage(detailedUrl);
  const $ = cheerio.load(html);

  const allocationText = $('.allocation .op').text().trim();

  if (!allocationText) {
    return [];
  }

  const unitNumbers = allocationText
    .split('+')
    .map((unit) => unit.trim())
    .filter((unit) => unit.length > 0);

  return unitNumbers;
}

async function extractOperator(detailedUrl: string): Promise<string> {
  const html = await fetchPage(detailedUrl);
  const $ = cheerio.load(html);

  const operatorText = $('#servicetitle .toc div').last().text().trim();
  return operatorText || 'Unknown';
}

async function extractCarriages(detailedUrl: string): Promise<number> {
  const html = await fetchPage(detailedUrl);
  const $ = cheerio.load(html);

  const formationText = $('.formation span').text().trim();

  const match = formationText.match(/(\d+)\s+coach/i);
  return match ? parseInt(match[1], 10) : 0;
}

async function extractStops(
  detailedUrl: string,
  includeTimes: boolean = true,
  includeNonStops: boolean = false
): Promise<Stop[]> {
  const html = await fetchPage(detailedUrl);
  const $ = cheerio.load(html);

  const stops: Stop[] = [];

  $('div.location.call.public').each((index, element) => {
    const $stop = $(element);

    const nameLink = $stop.find('.location a.name');
    const crsElement = nameLink.find('.crs');
    const crs = crsElement.text().trim();

    const fullNameText = nameLink.text();
    const name = fullNameText.replace(crs, '').trim();

    const platformElement = $stop.find('.platform span');
    const platform = platformElement.text().trim();

    if (!name) return;

    const stop: Stop = {
      name,
      isStop: true,
      ...(crs && { code: crs }),
      ...(platform && { platform }),
    };

    if (includeTimes) {
      const arrText = $stop.find('.gbtt .arr.c').text().trim();
      const depText = $stop.find('.gbtt .dep.c').text().trim();
      const realtimeArrText = $stop.find('.realtime .arr').text().trim();
      const realtimeDepText = $stop.find('.realtime .dep').text().trim();

      if (arrText) stop.scheduledArrival = arrText;
      if (depText) stop.scheduledDeparture = depText;
      if (realtimeArrText) stop.realtimeArrival = realtimeArrText;
      if (realtimeDepText) stop.realtimeDeparture = realtimeDepText;
    }

    stops.push(stop);
  });

  if (includeNonStops) {
    $('div.location.pass').each((index, element) => {
      const $stop = $(element);

      const nameLink = $stop.find('.location a.name');
      if (nameLink.length === 0) return;

      const fullText = nameLink.text();
      const crsMatch = fullText.match(/\[([A-Z0-9]+)\]/);
      const crs = crsMatch ? crsMatch[1] : null;
      const name = fullText.replace(/\s*\[[A-Z0-9]+\]\s*/, '').trim();

      if (!name) return;

      const nonStop: Stop = {
        name,
        isStop: false,
        ...(crs && { code: crs }),
      };

      if (includeTimes) {
        const depText = $stop.find('.gbtt .dep').text().trim();
        const realtimeDepText = $stop.find('.realtime .dep').text().trim();

        if (depText) nonStop.scheduledDeparture = depText;
        if (realtimeDepText) nonStop.realtimeDeparture = realtimeDepText;
      }

      stops.push(nonStop);
    });
  }

  return stops;
}

// ============ ENDPOINTS ============

// List all services from a station
app.post('/services', zValidator('json', ListServicesSchema), async (c) => {
  try {
    const { stationCodeOrName, date, fromTime } = c.req.valid('json');

    const stationCode = await getStationCode(stationCodeOrName);
    const resolvedDate = date || getTodayDate();
    const services = await listServices(stationCode, resolvedDate, fromTime);
    const stationName = await getStationName(stationCode);

    return c.json({
      stationCode,
      stationName,
      date: resolvedDate,
      count: services.length,
      services,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return c.json({ error: message }, 500);
  }
});

// Find services by time and optionally destination
app.post('/find', zValidator('json', FindServiceSchema), async (c) => {
  try {
    const { stationCodeOrName, date, time, destinationCodeOrName } =
      c.req.valid('json');

    const stationCode = await getStationCode(stationCodeOrName);

    let destination = destinationCodeOrName ?
        await getStationName(destinationCodeOrName)
      : undefined;

    if (destinationCodeOrName && !destination) {
      destination = destinationCodeOrName;
    }

    const resolvedDate = date || getTodayDate();
    const services = await listServices(stationCode, resolvedDate, time);
    const stationName = await getStationName(stationCode);
    const timeServices = services.filter((s) => s.time === time);

    if (!destination) {
      return c.json({
        stationCode,
        stationName,
        date: resolvedDate,
        time,
        count: timeServices.length,
        services: timeServices.map((s) => ({
          destination: s.destination,
          href: s.href,
        })),
      });
    }

    const href = await findServiceHref(
      stationCode,
      time,
      destination,
      resolvedDate
    );
    const simpleUrl = `https://www.realtimetrains.co.uk${href}`;
    const detailedUrl = await getDetailedUrl(simpleUrl);

    return c.json({
      stationCode,
      stationName,
      date: resolvedDate,
      time,
      destination,
      simpleUrl,
      detailedUrl,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return c.json({ error: message }, 500);
  }
});

// Get train unit numbers
app.post('/train', zValidator('json', GetTrainSchema), async (c) => {
  try {
    const { stationCodeOrName, date, time, destinationCodeOrName } =
      c.req.valid('json');

    const stationCode = await getStationCode(stationCodeOrName);

    let destination = await getStationName(destinationCodeOrName);
    if (!destination) {
      destination = destinationCodeOrName;
    }

    const resolvedDate = date || getTodayDate();
    const stationName = await getStationName(stationCode);

    const href = await findServiceHref(
      stationCode,
      time,
      destination,
      resolvedDate
    );
    const simpleUrl = `https://www.realtimetrains.co.uk${href}`;
    const detailedUrl = await getDetailedUrl(simpleUrl);
    const unitNumbers = await extractUnitNumbers(detailedUrl);

    const response: TrainResponse = {
      stationCode,
      stationName: stationName || 'Unknown',
      date: resolvedDate,
      time,
      destination,
      unitNumbers,
      urls: {
        simple: simpleUrl,
        detailed: detailedUrl,
      },
    };

    return c.json(response);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return c.json({ error: message }, 500);
  }
});

// Get detailed train info with stops
app.post(
  '/detailed',
  zValidator('json', GetDetailedSchema),
  async (c) => {
    try {
      const {
        stationCodeOrName,
        date,
        time,
        destinationCodeOrName,
        includeTimes,
        includeNonStops,
      } = c.req.valid('json');

      const stationCode = await getStationCode(stationCodeOrName);

      let destination = await getStationName(destinationCodeOrName);
      if (!destination) {
        destination = destinationCodeOrName;
      }

      const resolvedDate = date || getTodayDate();
      const stationName = await getStationName(stationCode);

      const href = await findServiceHref(
        stationCode,
        time,
        destination,
        resolvedDate
      );
      const simpleUrl = `https://www.realtimetrains.co.uk${href}`;
      const detailedUrl = await getDetailedUrl(simpleUrl);

      const [unitNumbers, operator, carriages, stops] = await Promise.all([
        extractUnitNumbers(detailedUrl),
        extractOperator(detailedUrl),
        extractCarriages(detailedUrl),
        extractStops(detailedUrl, includeTimes, includeNonStops),
      ]);

      const response: DetailedTrainResponse = {
        stationCode,
        stationName: stationName || 'Unknown',
        date: resolvedDate,
        time,
        destination,
        unitNumbers,
        operator,
        carriages,
        stops,
        urls: {
          simple: simpleUrl,
          detailed: detailedUrl,
        },
      };

      return c.json(response);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return c.json({ error: message }, 500);
    }
  }
);

app.get('/health', (c) => c.json({ status: 'ok' }));

export default app;