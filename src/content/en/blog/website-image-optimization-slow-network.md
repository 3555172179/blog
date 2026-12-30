---
title: "Website Image Optimization: When a Client Opens Your Site on a Slow Network"
description: "A slow network turned a routine product page into a lesson on website image optimization. Here is how I cut page weight without rebuilding the site."
pubDate: 2026-12-30
updatedDate:
tags: [foreign-trade-notes]
category: work
draft: false
---

The client's message arrived at 11 at night: "The product page just spins. I am on hotel wifi."

That phrase, hotel wifi, should have been my first clue. But I checked the page from my own connection and saw nothing wrong. Images loaded in about a second. The layout held. I replied that everything looked fine on my end and asked if he could try a different browser. He did. Same result.

## The real problem was not the browser

Two days later, still stuck, I asked him to send a screenshot of the browser's network tab. The numbers told the story: a product grid with twelve photos, each one a high resolution JPEG pulled straight from a phone camera. Total page weight was just over 9 MB. On a decent fiber line that is nothing. On a hotel connection shared by two hundred rooms, it is a wall.

The cost of my first assumption was two days of back and forth. I had optimized for my own network, not for the person trying to browse from a room with a weak signal and a VPN fighting for bandwidth.

## What I changed without rebuilding the site

I did not redesign anything. I compressed the largest images first. Most product photos came in at 4000 pixels wide or more, but the layout displayed them at 600. I resized them to 1200 pixels wide, which kept enough quality for retina screens without the absurd file size.

Then I switched the largest photos from JPEG to WebP where the platform allowed it. The fallback stayed JPEG for older browsers. That one change cut the image payload by roughly half on the pages I tested.

Finally, I added lazy loading to the product grid. The photos below the fold no longer loaded until the user scrolled near them. For a page with twelve images, that meant the first paint only needed three or four photos instead of all twelve.

## The number that mattered

After the changes, the product page weighed about 2.1 MB total. Not perfect, but the client could open it on the same hotel wifi without waiting through a spinner.

The mistake I keep coming back to is not technical. It was testing only from a fast connection and assuming the problem lived somewhere else. A slow network is not an edge case for a foreign trade client. It is often the default.

Now I test image-heavy pages with browser throttling set to a slow 3G profile before sending a link. It takes an extra minute and it has already caught two more pages that looked fine on my end but would have embarrassed us on the client's.
