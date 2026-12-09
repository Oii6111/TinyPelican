# dsh-memewiki in TinyPelican

The deep reply preset loads the `search_meme_wiki` tool from this directory. The tool queries the bundled SQLite dictionary in read-only mode and returns a single matching entry. The upstream prefetch, settings UI, network update and public submission features are outside this integration.

The dictionary and lookup order come from [thawline/dsh-memewiki 0.1.20](https://github.com/thawline/dsh-memewiki/tree/588ec315a3c231e38e59ee00a79316d8eea2b3cb). TinyPelican adapts the tool registration and output to its own DSH preset. See `LICENSE` for the upstream MIT code license and `NOTICE` for the separate dictionary data attribution to the original project and cnmeme.wiki.
