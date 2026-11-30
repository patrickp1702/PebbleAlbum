# Third-party notices

PebbleAlbum's own code is under the licence stated in `package.json`. This file
lists third-party material that is **embedded in the source tree** (npm
dependencies carry their own licence files inside `node_modules`).

## Lucide icons

`src/components/ui/icons.ts` contains SVG path data taken from, or adapted
from, the Lucide icon set (https://lucide.dev), which is a fork of Feather
Icons. The remaining glyphs in that file were drawn for this project.

### Lucide — ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part
of Feather (MIT). All other copyright (c) for Lucide are held by Lucide
Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

### Feather — MIT License

Copyright (c) 2013-2022 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Bundled fonts (SIL Open Font License 1.1)

The fonts in `assets/fonts/` (woff2 for the app, static TTF copies in `assets/fonts/ttf/` for the MCP preview renderer) are Google Fonts families distributed through the `@fontsource/*` npm packages. Each family is licensed under the SIL Open Font License, Version 1.1 (https://openfontlicense.org); the full licence text and the copyright notice are kept next to the files as `assets/fonts/<family>/OFL.txt`. The fonts are used unmodified apart from format conversion (woff2 to TTF) and font-name metadata normalisation in the TTF copies.

| Family | Licence file | Copyright |
|---|---|---|
| Inter | `assets/fonts/inter/OFL.txt` | Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) |
| Playfair Display | `assets/fonts/playfair-display/OFL.txt` | Copyright 2017 The Playfair Display Project Authors (https://github.com/clauseggers/Playfair-Display), with Reserved Font Name "Playfair Display". |
| Great Vibes | `assets/fonts/great-vibes/OFL.txt` | Copyright 2010 The Great Vibes Pro Project Authors (https://github.com/googlefonts/great-vibes) |
| Bodoni Moda | `assets/fonts/bodoni-moda/OFL.txt` | Copyright 2020 The Bodoni Moda Project Authors (https://github.com/indestructible-type/Bodoni) |
| Montserrat | `assets/fonts/montserrat/OFL.txt` | Copyright 2011 The Montserrat Project Authors (https://github.com/JulietaUla/Montserrat) |
| Cormorant Garamond | `assets/fonts/cormorant-garamond/OFL.txt` | Copyright 2015 The Cormorant Project Authors (github.com/CatharsisFonts/Cormorant) |
| Lato | `assets/fonts/lato/OFL.txt` | Copyright (c) 2010-2011 by tyPoland Lukasz Dziedzic (team@latofonts.com) with Reserved Font Name "Lato" |
| Cinzel | `assets/fonts/cinzel/OFL.txt` | Copyright 2020 The Cinzel Project Authors (https://github.com/NDISCOVER/Cinzel) |
| Raleway | `assets/fonts/raleway/OFL.txt` | Copyright 2010 The Raleway Project Authors (impallari@gmail.com), with Reserved Font Name "Raleway". |
| Abril Fatface | `assets/fonts/abril-fatface/OFL.txt` | Copyright (c) 2011, Copyright (c) 2011, TypeTogether (www.type-together.com info@type-together.com), with Reserved Font Names "Abril" and "Abril Fatface" |
| Source Serif Pro | `assets/fonts/source-serif-pro/OFL.txt` | Copyright 2014 Adobe Systems Incorporated, with Reserved Font Name "Source" |
| Nunito | `assets/fonts/nunito/OFL.txt` | Copyright 2014 The Nunito Project Authors (https://github.com/googlefonts/nunito) |
| Josefin Sans | `assets/fonts/josefin-sans/OFL.txt` | Copyright 2010 The Josefin Sans Project Authors (https://github.com/ThomasJockin/JosefinSansFont-master), with Reserved Font Name "Josefin Sans". |
| Merriweather | `assets/fonts/merriweather/OFL.txt` | Copyright 2024 The Merriweather Project Authors (https://github.com/EbenSorkin/Merriweather4) with Reserved Font Name "Merriweather". |
| Pacifico | `assets/fonts/pacifico/OFL.txt` | Copyright 2018 The Pacifico Project Authors (https://github.com/googlefonts/Pacifico) |
| Quicksand | `assets/fonts/quicksand/OFL.txt` | Copyright 2019 The Quicksand Project Authors (https://github.com/andrew-paglinawan/QuicksandFamily.git), with Reserved Font Name "Quicksand" |
| Bebas Neue | `assets/fonts/bebas-neue/OFL.txt` | Copyright 2019 The Bebas Neue Project Authors (https://github.com/dharmatype/Bebas-Neue) |
| Roboto | `assets/fonts/roboto/OFL.txt` | Copyright 2011 The Roboto Project Authors (https://github.com/googlefonts/roboto-classic) |
| Allura | `assets/fonts/allura/OFL.txt` | Copyright 2010 The Allura Project Authors (https://github.com/googlefonts/allura) |
| EB Garamond | `assets/fonts/eb-garamond/OFL.txt` | Copyright 2017 The EB Garamond Project Authors (https://github.com/octaviopardo/EBGaramond12) |
| Fredoka One | `assets/fonts/fredoka-one/OFL.txt` | Copyright (c) 2011 Milena B Brandao (milenabbrandao@gmail.com), with Reserved Font Name "Fredoka" |
| Poppins | `assets/fonts/poppins/OFL.txt` | Copyright 2020 The Poppins Project Authors (https://github.com/itfoundry/Poppins) |
| Libre Baskerville | `assets/fonts/libre-baskerville/OFL.txt` | Copyright 2012 The Libre Baskerville Project Authors (https://github.com/impallari/Libre-Baskerville) |
| Open Sans | `assets/fonts/open-sans/OFL.txt` | Copyright 2020 The Open Sans Project Authors (https://github.com/googlefonts/opensans) |
| Oswald | `assets/fonts/oswald/OFL.txt` | Copyright 2016 The Oswald Project Authors (https://github.com/googlefonts/OswaldFont) |
| Cabin | `assets/fonts/cabin/OFL.txt` | Copyright 2018 The Cabin Project Authors (https://github.com/impallari/Cabin) |
| Courgette | `assets/fonts/courgette/OFL.txt` | Copyright (c) 2012, Sorkin Type Co (www.sorkintype.com eben@eyebytes.com) with Reserved Font Name "Courgette". |
| Caveat | `assets/fonts/caveat/OFL.txt` | Copyright 2014 The Caveat Project Authors (https://github.com/googlefonts/caveat) |
| Patrick Hand | `assets/fonts/patrick-hand/OFL.txt` | Copyright (c) 2010-2012 Patrick Wagesreiter (mail@patrickwagesreiter.at) |
| Shadows Into Light | `assets/fonts/shadows-into-light/OFL.txt` | Copyright (c) 2010, Kimberly Geswein (kimberlygeswein.com kimberlygeswein@gmail.com) |
| Baloo 2 | `assets/fonts/baloo-2/OFL.txt` | Copyright 2019 The Baloo 2 Project Authors (https://github.com/EkType/Baloo2) |
| Instrument Serif | `assets/fonts/instrument-serif/OFL.txt` | Copyright 2022 The Instrument Serif Project Authors (https://github.com/Instrument/instrument-serif) |
| Italiana | `assets/fonts/italiana/OFL.txt` | Copyright (c) 2011 by Santiago Orozco (hi@typemade.mx) with reserved name Italiana |
| Pinyon Script | `assets/fonts/pinyon-script/OFL.txt` | Copyright 2022 The PinyonScript Project Authors (https://github.com/SorkinType/Pinyon) |
| Parisienne | `assets/fonts/parisienne/OFL.txt` | Copyright (c) 2012 by Brian J. Bonislawsky DBA Astigmatic (AOETI) (astigma@astigmatic.com), with Reserved Font Name "Parisienne" |
| Tenor Sans | `assets/fonts/tenor-sans/OFL.txt` | Copyright (c) 2010, 2011, Denis Masharov <denis.masharov@gmail.com> |
| Jost | `assets/fonts/jost/OFL.txt` | Copyright 2020 The Jost Project Authors (https://github.com/indestructible-type/Jost) |
| Gilda Display | `assets/fonts/gilda-display/OFL.txt` | Copyright 2012 The Gilda Display Project Authors (https://github.com/etunni/gilda-display) with Reserved Font Name 'Gilda'. |
| Bellefair | `assets/fonts/bellefair/OFL.txt` | Copyright 2015 The Bellefair Project Authors (https://github.com/shinntype/bellefair) |
| Fraunces | `assets/fonts/fraunces/OFL.txt` | Copyright 2020 The Fraunces Project Authors (github.com/undercasetype/Fraunces) |
| DM Serif Display | `assets/fonts/dm-serif-display/OFL.txt` | Copyright 2014 - 2017 Adobe Systems Incorporated (http://www.adobe.com/), with Reserved Font Name 'Source'. Copyright 2019 Google LLC. |
| Marcellus | `assets/fonts/marcellus/OFL.txt` | Copyright (c) 2012 by Brian J. Bonislawsky DBA Astigmatic (AOETI) (astigma@astigmatic.com), with Reserved Font Name "Marcellus" |
| Cormorant | `assets/fonts/cormorant/OFL.txt` | Copyright 2015 The Cormorant Project Authors (github.com/CatharsisFonts/Cormorant) |
| Gloock | `assets/fonts/gloock/OFL.txt` | Copyright 2022 The Gloock Project Authors (https://github.com/duartp/gloock) |
| Mrs Saint Delafield | `assets/fonts/mrs-saint-delafield/OFL.txt` | Copyright (c) 2004 Alejandro Paul (sudtipos@sudtipos.com), with Reserved Font Name "Mrs Saint Delafield" |
| Italianno | `assets/fonts/italianno/OFL.txt` | Copyright 2009 The Italianno Project Authors (https://github.com/googlefonts/italianno) |
