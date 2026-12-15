# WikiTrip

A hands-free audio tour guide for your phone, powered by Wikipedia. Tap **Start**, put the phone away, and WikiTrip reads aloud the stories behind the places you walk, ride or drive past.

**Open it:** https://ifeellikechicken2nite.github.io/wikitrip/

## How it picks stories
Nearby articles come from Wikipedia's geosearch. Each one is scored by:
- **Editorial quality**: Featured / Good / A–Stub class and importance from WikiProject assessments (English Wikipedia)
- **Length** of the article
- **Popularity**: page views over the last 30 days
- **Landmark-ness**: boosts for cultural sites, penalties for stations, hotels, schools and the like
- **Proximity**, scaled by how fast you're moving, with places behind you counting for less

## Sources (each can be switched on or off in Settings)
- **Wikipedia landmarks**
- **Haunted and paranormal**: articles near you that mention hauntings, with the ghost story read aloud (English only)
- **Historical events**: Wikidata events with a place and date, off by default; today's anniversaries get a boost

You can also skip whole topics or custom keywords, set the voice, speed, story length and quiet time, and try it anywhere with "Pretend you're standing at…".

## Notes
- One self-contained `index.html`, no build step. Settings and history stay in your browser's local storage.
- Phones stop web pages from speaking when the screen locks, so WikiTrip keeps the screen awake. For OLED screens, the app shifts a few pixels every minute and can switch to a black "pocket" screen.
- Content from Wikipedia (CC BY-SA) and Wikidata (CC0).
