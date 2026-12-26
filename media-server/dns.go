package main

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"
)

// Android 机顶盒上没有 /etc/resolv.conf，Go 的默认 resolver 无法解析域名。
// 这里用自定义 resolver 直连公共 DNS（UDP），保证服务在盒子上也能解析域名。
var customDNS = &net.Resolver{
	PreferGo: true,
	Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
		d := &net.Dialer{Timeout: 4 * time.Second}
		// 依次尝试公共 DNS，哪个可达用哪个
		for _, server := range []string{"223.5.5.5:53", "119.29.29.29:53", "114.114.114.114:53"} {
			conn, err := d.DialContext(ctx, "udp", server)
			if err == nil {
				return conn, nil
			}
		}
		return d.DialContext(ctx, "udp", address)
	},
}

// DHT 引导节点（BT 网络的入口）。Android 上 Go 解析不了域名，
// 必须自己用公共 DNS 解析成 IP 再交给 DHT，否则引导必然失败。
var dhtBootstrapHosts = []string{
	"router.bittorrent.com:6881",
	"dht.transmissionbt.com:6881",
	"router.utorrent.com:6881",
	"dht.libtorrent.org:25401",
	"dht.aelitis.com:6881",
}

// ResolveDHTBootstrap 把引导节点域名解析成 UDP 地址
func ResolveDHTBootstrap(network string) ([]*net.UDPAddr, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	var out []*net.UDPAddr
	for _, hp := range dhtBootstrapHosts {
		host, port, err := net.SplitHostPort(hp)
		if err != nil {
			continue
		}
		p := 6881
		if n, err := net.LookupPort("udp", port); err == nil {
			p = n
		}
		ips, err := customDNS.LookupIP(ctx, "ip4", host)
		if err != nil || len(ips) == 0 {
			continue
		}
		for _, ip := range ips {
			out = append(out, &net.UDPAddr{IP: ip, Port: p})
			break // 每个域名取一个地址即可
		}
	}
	if len(out) == 0 {
		return nil, errNoBootstrap
	}
	return out, nil
}

var errNoBootstrap = errors.New("DHT 引导节点全部解析失败")

const (
	dnsCacheTTL    = 60 * time.Second
	badIPCooldown  = 60 * time.Second
	dialIPTimeout  = 6 * time.Second
	maxParallelIPs = 4
)

type dnsLookupCall struct {
	done chan struct{}
	ips  []net.IP
	err  error
}

var dnsState = struct {
	sync.Mutex
	items  map[string]dnsCacheItem
	calls  map[string]*dnsLookupCall
	badIPs map[string]time.Time
	rr     int
}{
	items:  map[string]dnsCacheItem{},
	calls:  map[string]*dnsLookupCall{},
	badIPs: map[string]time.Time{},
}

type dnsCacheItem struct {
	ips []net.IP
	exp time.Time
}

// lookupIPCached 带短 TTL 缓存和并发合并的公共 DNS 查询，避免每新建一条连接都发一次 UDP 查询
func lookupIPCached(ctx context.Context, host string) ([]net.IP, error) {
	dnsState.Lock()
	if it, ok := dnsState.items[host]; ok && time.Now().Before(it.exp) {
		out := append([]net.IP(nil), it.ips...)
		dnsState.Unlock()
		return out, nil
	}
	if call, ok := dnsState.calls[host]; ok {
		dnsState.Unlock()
		select {
		case <-call.done:
			return append([]net.IP(nil), call.ips...), call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &dnsLookupCall{done: make(chan struct{})}
	dnsState.calls[host] = call
	dnsState.Unlock()

	// 查询生命周期不绑单个调用方：一个调用方取消不应把正在等同一次查询的其他下载工位一起拖失败
	lctx, lcancel := context.WithTimeout(context.Background(), 5*time.Second)
	ips, err := customDNS.LookupIP(lctx, "ip4", host)
	lcancel()

	dnsState.Lock()
	call.ips, call.err = ips, err
	if err == nil && len(ips) > 0 {
		dnsState.items[host] = dnsCacheItem{ips: append([]net.IP(nil), ips...), exp: time.Now().Add(dnsCacheTTL)}
	}
	delete(dnsState.calls, host)
	close(call.done)
	dnsState.Unlock()
	return ips, err
}

func markIPBad(ip net.IP) {
	dnsState.Lock()
	dnsState.badIPs[ip.String()] = time.Now().Add(badIPCooldown)
	dnsState.Unlock()
}

// dialWithDNS 自定义拨号：用公共 DNS 解析后轮换挑选候选 IP 并发连接。
// 第一个连上的胜出后立即取消其余拨号，并在后台关闭迟到的连接，不泄漏 ESTABLISHED 套接字。
func dialWithDNS(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if net.ParseIP(host) != nil {
		// 已是 IP，直接连
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}
	ips, err := lookupIPCached(ctx, host)
	if err != nil || len(ips) == 0 {
		// 兜底走系统解析（宿主机有 resolv.conf 时）
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}
	now := time.Now()
	var fresh []net.IP
	for _, ip := range ips {
		dnsState.Lock()
		until, bad := dnsState.badIPs[ip.String()]
		dnsState.Unlock()
		if !(bad && now.Before(until)) {
			fresh = append(fresh, ip)
		}
	}
	pool := fresh
	if len(pool) == 0 {
		pool = ips
	}
	// 轮转起点：即使 DNS 返回顺序固定，也不会永远只拨列表前几个 IP
	dnsState.Lock()
	start := dnsState.rr % len(pool)
	dnsState.rr++
	dnsState.Unlock()
	ordered := make([]net.IP, 0, min(maxParallelIPs, len(pool)))
	for i := 0; i < len(pool) && len(ordered) < maxParallelIPs; i++ {
		ordered = append(ordered, pool[(start+i)%len(pool)])
	}
	return dialCandidates(ctx, network, port, ordered)
}

// dialCandidateIP 单候选 IP 拨号（var 便于测试注入受控的迟到连接）
var dialCandidateIP = func(ctx context.Context, network, address string) (net.Conn, error) {
	d := net.Dialer{Timeout: dialIPTimeout}
	return d.DialContext(ctx, network, address)
}

// dialCandidates 并发拨号候选 IP：第一个连上的胜出并立即取消其余拨号，
// 后台收齐并关闭其余迟到成功的连接，避免 ESTABLISHED 套接字泄漏。
func dialCandidates(ctx context.Context, network, port string, ordered []net.IP) (net.Conn, error) {
	type result struct {
		conn net.Conn
		ip   net.IP
		err  error
	}
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	n := len(ordered)
	ch := make(chan result, n)
	for _, ip := range ordered {
		go func(ip net.IP) {
			c, err := dialCandidateIP(cctx, network, net.JoinHostPort(ip.String(), port))
			ch <- result{c, ip, err}
		}(ip)
	}
	var lastErr error
	for i := 0; i < n; i++ {
		r := <-ch
		if r.err == nil {
			cancel()
			if left := n - i - 1; left > 0 {
				go func() {
					for range left {
						if rr := <-ch; rr.conn != nil {
							rr.conn.Close()
						}
					}
				}()
			}
			return r.conn, nil
		}
		markIPBad(r.ip)
		lastErr = r.err
	}
	if lastErr == nil {
		lastErr = errors.New("没有可连接的候选地址")
	}
	return nil, lastErr
}
