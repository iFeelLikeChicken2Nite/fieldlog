# Fieldlog

A hands-free audio tour guide for your phone, powered by Wikipedia. Tap **Start**, put the phone away, and Fieldlog reads aloud the stories behind the places you walk, ride or drive past.

**Open it:** https://ifeellikechicken2nite.github.io/roadlore/

## How it picks stories
Nearby articles come from Wikipedia's geosearch. Each one is scored by:
- **Editorial quality**: Featured / Good / A–Stub class and importance from WikiProject assessments (English Wikipedia)
- **Length** of the article
- **Popularity**: page views over the last 30 days
- **Landmark-ness**: boosts for cultural sites, penalties for stations, hotels, schools and the like
- **Proximity**, scaled by how fast you're moving, with places behind you counting for less

## Interests (each can be switched on or off in Settings)
- **Wikipedia landmarks**
- **Haunted and paranormal**: articles near you that mention hauntings, with the ghost story read aloud (English only)
- **Shadowlands haunted places**: about 11,000 reported hauntings across the US from the Shadowlands Haunted Places Index (via the TidyTuesday copy). Anonymous, unverified reports, read live from that public copy and cached on your phone, not stored in this repo
- **Historical events**: Wikidata events with a place and date, off by default; today's anniversaries get a boost

You can also skip whole topics or custom keywords, set the voice, speed, story length and quiet time, and try it anywhere with "Pretend you're standing at…".

## Look
A treasure-map design: a live map (OpenStreetMap, tinted like parchment) shows your trail, story pins and a red X on the next story. All controls sit in an "explorer's journal" with double-rule edges, and every story you hear stamps your **Passport**. Tap the star on any story to keep it under Starred. Light mode is parchment and ivory; dark mode is the same map by lantern light.

## Styles
Pick a style in Settings: **Lantern quest** (the default: glowing pins and soft shapes, gold on deep indigo at night) or **Treasure map** (parchment, ink and a field journal). Each has light and dark versions.

## App
Settings → App can install Fieldlog to your home screen, back up your Passport, stars and settings to a file, restore from that file, or reset everything.

## Notes
- A single `index.html` plus Leaflet 1.9.4 in `vendor/` (BSD-2 licence), no build step. Map tiles © OpenStreetMap contributors. Settings and history stay in your browser's local storage.
- Phones stop web pages from speaking when the screen locks, so Fieldlog keeps the screen awake. For OLED screens, the app shifts a few pixels every minute and can switch to a black "pocket" screen.
- Content from Wikipedia (CC BY-SA) and Wikidata (CC0).
