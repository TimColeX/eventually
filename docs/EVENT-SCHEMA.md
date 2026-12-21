# Event data format

How Eventually stores events, and the field names its API uses.

> **Source:** pieced together from what this repo's code reads and writes
> (`src/auth.js`, `src/api.js`, `src/data.js`, `tools/build-city-pages.js`).
> The authoritative table definitions (`01_schema.sql` and later migrations) live in
> the private backend repo, so a few server-only columns may be missing here.
> Last checked: 2026-12-21.

## How it's stored

- **Database:** Supabase Postgres, read through its REST API (`/rest/v1/...`).
- **Main tables:**
  - `events` holds one row per event.
  - `event_sources` holds the ticket link and price, linked by `event_id`. Today every event has exactly one source.
- **Pictures:** Supabase Storage, in the `event-images` bucket. The public URL goes in `events.image_url`.
- **Dates:** ISO 8601 timestamps in UTC, e.g. `2026-12-20T19:00:00.000Z`. The event's own time zone is stored separately in `timezone`.

## `events` table

| Field | Type | Notes |
|---|---|---|
| `event_id` | text (primary key) | Your own events use the app's id. Imported events use the source's id. |
| `title` | text | |
| `description` | text, nullable | Left empty when the source gives none; no made-up text. |
| `category` | text | Must be one of the categories listed below. |
| `start_time` | timestamptz | Required. |
| `end_time` | timestamptz, nullable | |
| `timezone` | text, nullable | IANA name, e.g. `America/Regina`. |
| `city`, `country` | text | The globe groups events by city **and** country, so both matter. |
| `venue`, `address` | text, nullable | |
| `lat`, `lon` | number | Required for the event to appear on the globe. |
| `image_url` | text, nullable | Live picture. |
| `image_pending` | text, nullable | Uploaded picture waiting in the Review queue. |
| `display_source` | text | `ticketmaster`, `showpass`, `native` or `orbit`. |
| `is_native` | boolean | `true` for events published on Eventually. |
| `published` | boolean | |
| `popularity` | number, 0–1 | Ranking weight for the globe glow only. New events start at 0.4. |
| `source_count` | int | |
| `cheapest_source_id` | text, nullable | |
| `feature_requested` | boolean | The organiser asks to be featured. |
| `sponsored` | boolean | **Server-locked** (`trg_lock_sponsored`). Only an admin can set it. |
| `collect_registrations` | boolean | |
| `capacity` | int, nullable | |
| `organiser_name` | text, nullable | The only organiser name the app shows publicly. Optional column: present once its migration has been run. |
| `performers` | optional | Only present if its migration has been run. |
| `created_by` | uuid | The publishing user. |
| `created_at`, `updated_at` | timestamptz | A trigger (`trg_events_geo`) sets `updated_at` on every update. |
| `ticket_url` | text | Resolved on the server by the `/go` redirect. |

## `event_sources` table

| Field | Notes |
|---|---|
| `source_id` | e.g. `natsrc_<event_id>` for events published on Eventually. |
| `event_id` | Links to `events`. |
| `source` | Same keys as `display_source`. |
| `url` | Ticket link. |
| `price`, `currency` | `price` `null` means "Register"; `0` means "Free". |
| `badge` | |
| `organizer` | Now always `null`, because it used to leak organisers' email usernames. This table is readable by anyone with the public key. |
| `last_updated` | timestamptz |

Any write to `event_sources` calls `sync_event_ticket`, which updates the parent event, and that bumps its `updated_at`.

## Categories

Exact spelling. Anything else is shown as Community.

Music, Tech, Business, Arts, Food & Drink, Sports, Film & Media, Community, Nightlife, Comedy, Family, Expos & Fairs

Defined in `CATEGORIES` in `src/data.js`.

## Sources

Defined in `SOURCES` in `src/data.js`:

| Key | Label |
|---|---|
| `ticketmaster` | Ticketmaster |
| `showpass` | Showpass |
| `native` | Eventually |
| `orbit` | Eventually Native |

## API calls the app uses

- **`POST /rest/v1/rpc/events_in_view`** loads the globe.
  - Body: `min_lat`, `min_lon`, `max_lat`, `max_lon`, `to_ts`, `cats`.
  - It returns trimmed rows with `has_ticket`, `ticket_price` and `ticket_source` in place of the full source list.
  - Descriptions and ticket URLs are fetched only when an event is opened.
- **`rpc/search_events`** and **`rpc/search_cities`** power search.
- **Other tables the app touches:** `user_events` (saved and going), `organiser_venues`, `eventcasts`, `city_content`, `app_config`, `briefing_sponsors`, `daily_briefings`, `profiles`.

## Adding a new importer

1. Write a row to `events` and a matching row to `event_sources`. Fill in `lat`, `lon`, `timezone` and `country`.
2. Add the new source key to `SOURCES` in `src/data.js` in the same change, e.g. `eventbrite`. If it's missing, cards silently show the raw key with the default colour.
3. Only write a row when the event has actually changed. Rewriting unchanged rows bumps `updated_at`, which makes the city-pages build fetch them again and costs Supabase egress.
