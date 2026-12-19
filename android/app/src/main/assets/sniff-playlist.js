// 仅在隐藏播放页中安装。观察播放器已经读取的结果，不额外发请求或复制整段视频。
(() => {
  const bridge = window.fcPlaylist
  if (!bridge || !/^https?:$/.test(location.protocol)) return
  const id = '__CAPTURE_ID__'
  const limit = 512 * 1024
  const methods = new WeakMap()
  let count = 0

  function inspect(method, url, value) {
    if (count >= 4 || !url || !/^https?:\/\//i.test(url) || !value || !method) return
    if (value instanceof ArrayBuffer) {
      if (value.byteLength > limit) return
      const head = new Uint8Array(value, 0, Math.min(value.byteLength, 64))
      if (!new TextDecoder().decode(head).trimStart().startsWith('#EXTM3U')) return
      value = new TextDecoder().decode(value)
    }
    if (typeof value !== 'string' || value.length > limit) return
    const text = value.trim()
    if (!/^#EXTM3U\r?\n/.test(text)) return
    method = method.toUpperCase()
    // GET 仍由盒子按地址读取，只有无法直接重放的请求才带正文。
    bridge.postMessage(JSON.stringify({ id, url, method, playlist: method === 'GET' ? '' : text }))
    count++
  }

  if (window.fetch && window.Response) {
    const fetch = window.fetch
    window.fetch = function (input, init) {
      const method = String((init && init.method) || (input && input.method) || 'GET')
      return fetch.apply(this, arguments).then(response => {
        methods.set(response, method)
        return response
      })
    }
    const clone = Response.prototype.clone
    Response.prototype.clone = function () {
      const copy = clone.call(this)
      if (methods.has(this)) methods.set(copy, methods.get(this))
      return copy
    }
    for (const key of ['text', 'arrayBuffer']) {
      const read = Response.prototype[key]
      if (!read) continue
      Response.prototype[key] = function () {
        return read.apply(this, arguments).then(value => {
          try { if (this.ok) inspect(methods.get(this), this.url, value) } catch (_) {}
          return value
        })
      }
    }
  }
  const open = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function (method) {
    const result = open.apply(this, arguments)
    if (!methods.has(this)) {
      this.addEventListener('load', function () {
        try {
          if (this.status >= 200 && this.status < 300) inspect(methods.get(this), this.responseURL, this.response)
        } catch (_) {}
      })
    }
    methods.set(this, String(method))
    return result
  }
})()
