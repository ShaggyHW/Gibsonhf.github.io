(function(factory, window) {
    // define an AMD module that relies on 'leaflet'
    if (typeof define === 'function' && define.amd) {
        define(['leaflet'], factory);

        // define a Common JS module that relies on 'leaflet'
    } else if (typeof exports === 'object') {
        module.exports = factory(require('leaflet'));
    }

    // attach your plugin to the global 'L' variable
    if (typeof window !== 'undefined' && window.L) {
        factory(L);
    }
}(function(L) {
    const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

    const sleep = (ms, signal) => new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        if (signal) {
            signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
        }
    });

    /*
     * Tile layer that loads tiles via fetch() so that it can:
     *  - tell a genuinely missing tile (404, expected: trivial tiles are not stored)
     *    apart from a transient failure (403/429/5xx/network error/stalled request)
     *  - time out requests that hang instead of leaving a black square forever
     *  - fall back to mirror URLs (options.fallbackUrls) and retry with backoff
     *
     * Options:
     *  fallbackUrls: [template, ...]  tried in order after the primary url
     *  tileTimeout:  ms before a single request is abandoned (default 10000)
     *  tileRetries:  extra rounds over all sources after transient failures (default 2)
     */
    L.TileLayer.Main = L.TileLayer.extend({
        options: {
            fallbackUrls: [],
            tileTimeout: 10000,
            tileRetries: 2,
        },

        initialize(url, options) {
            this._url = url;
            L.setOptions(this, options);
        },

        _tileUrlFrom(template, coords) {
            return L.Util.template(template, {
                source: this.options.source,
                mapId: this._map._mapId,
                zoom: coords.z,
                plane: this._map._plane || 0,
                x: coords.x,
                y: -(1 + coords.y),
            });
        },

        getTileUrl(coords) {
            return this._tileUrlFrom(this._url, coords);
        },

        _tileUrls(coords) {
            return [this._url, ...(this.options.fallbackUrls || [])].map(t => this._tileUrlFrom(t, coords));
        },

        // Resolves with a Blob, or null if the tile genuinely does not exist.
        // Rejects if every source failed for every retry round, or if aborted.
        async _fetchTile(urls, signal) {
            const rounds = 1 + Math.max(0, this.options.tileRetries | 0);
            let lastError = null;

            for (let round = 0; round < rounds; round++) {
                if (round > 0) {
                    await sleep(1000 * Math.pow(2, round - 1) + Math.random() * 500, signal);
                }
                for (const url of urls) {
                    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

                    const attempt = new AbortController();
                    const onAbort = () => attempt.abort();
                    signal.addEventListener('abort', onAbort, { once: true });
                    const timer = setTimeout(() => attempt.abort(), this.options.tileTimeout);
                    try {
                        const res = await fetch(url, { signal: attempt.signal, mode: 'cors', credentials: 'omit' });
                        if (res.ok) {
                            const blob = await res.blob();
                            if (blob.type && !blob.type.startsWith('image/')) {
                                lastError = new Error(`Unexpected content-type ${blob.type} from ${url}`);
                                continue;
                            }
                            return blob;
                        }
                        if (res.status === 404) {
                            // Expected: trivial tiles are not stored to save space.
                            return null;
                        }
                        // 403 (e.g. jsDelivr "package size exceeded"), 429, 5xx: try the next source
                        lastError = new Error(`HTTP ${res.status} from ${url}`);
                    } catch (err) {
                        if (signal.aborted) throw err;
                        // network error or our timeout: try the next source
                        lastError = err;
                    } finally {
                        clearTimeout(timer);
                        signal.removeEventListener('abort', onAbort);
                    }
                }
            }
            throw lastError || new Error('Tile could not be loaded');
        },

        // Fetches a tile and resolves with a src for it (object URL or empty image).
        async _loadTileSrc(coords, signal) {
            const blob = await this._fetchTile(this._tileUrls(coords), signal);
            return blob ? URL.createObjectURL(blob) : null;
        },

        createTile(coords, done) {
            const tile = document.createElement('img');
            tile.alt = '';
            tile.setAttribute('role', 'presentation');

            const controller = new AbortController();
            tile._abortTile = () => controller.abort();

            // (plane/mapId changes fire viewreset, which removes these tiles and aborts their fetches)
            this._loadTileSrc(coords, controller.signal).then(src => {
                if (controller.signal.aborted) {
                    if (src) URL.revokeObjectURL(src);
                    return;
                }
                tile._abortTile = null;

                if (!src) {
                    // Missing tile: nothing to draw, but it is "loaded" as far as Leaflet is concerned.
                    done(null, tile);
                    return;
                }
                tile.onload = () => {
                    URL.revokeObjectURL(src);
                    done(null, tile);
                };
                tile.onerror = () => {
                    URL.revokeObjectURL(src);
                    done(new Error('Tile image could not be decoded'), tile);
                };
                tile.src = src;
            }).catch(err => {
                if (controller.signal.aborted) return;
                tile._abortTile = null;
                done(err, tile);
            });

            return tile;
        },

        _abortTileEl(el) {
            if (el && el._abortTile) {
                el._abortTile();
                el._abortTile = null;
            }
        },

        _removeTile(key) {
            const tile = this._tiles[key];
            if (tile) this._abortTileEl(tile.el);
            return L.TileLayer.prototype._removeTile.call(this, key);
        },

        _abortLoading() {
            for (const key in this._tiles) {
                if (this._tiles[key].coords.z !== this._tileZoom) {
                    this._abortTileEl(this._tiles[key].el);
                }
            }
            return L.TileLayer.prototype._abortLoading.call(this);
        },

        // Reloads a single tile element in place; the old image stays visible until the new one is ready.
        async _refreshTile(el, coords, isCurrent = () => true) {
            this._abortTileEl(el);
            const controller = new AbortController();
            el._abortTile = () => controller.abort();

            let src;
            try {
                src = await this._loadTileSrc(coords, controller.signal);
            } catch (err) {
                if (!controller.signal.aborted) el._abortTile = null;
                return; // keep whatever is currently shown
            }
            el._abortTile = null;

            await new Promise(resolve => L.Util.requestAnimFrame(resolve));
            if (controller.signal.aborted || !isCurrent()) {
                if (src) URL.revokeObjectURL(src);
                return;
            }
            await new Promise(resolve => {
                el.onload = el.onerror = () => {
                    if (src) URL.revokeObjectURL(src);
                    resolve();
                };
                el.src = src || EMPTY_IMAGE;
            });
        },

        // "fix" for flickering:
        //
        // https://github.com/Leaflet/Leaflet/issues/6659
        // inspired by https://gist.github.com/barryhunter/e42f0c4756e34d5d07db4a170c7ec680
        refresh: async function(sentinel) {
            const sentinel_ref = `${sentinel}`;

            const pending_states = [];

            for (const tile of Object.values(this._tiles)) {
                if (tile.current && tile.active) {
                    pending_states.push(this._refreshTile(tile.el, tile.coords, () => `${sentinel}` === sentinel_ref));
                }
            }

            await Promise.allSettled(pending_states);
        },
    });

    L.tileLayer.main = (url, options) => new L.TileLayer.Main(url, options);
}, window));
