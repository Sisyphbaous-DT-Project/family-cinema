package main

import (
	"context"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

// 并发拨号多个 IP 时，第一个连上后其余迟到的成功连接必须被关闭，不能泄漏挂在服务器上
func TestDialCandidatesClosesLosingConns(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var accepted atomic.Int32
	closedCh := make(chan struct{}, 16)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			go func(c net.Conn) {
				io.Copy(io.Discard, c)
				c.Close()
				closedCh <- struct{}{}
			}(c)
		}
	}()

	_, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	ips := []net.IP{
		net.ParseIP("127.0.0.1"), net.ParseIP("127.0.0.1"),
		net.ParseIP("127.0.0.1"), net.ParseIP("127.0.0.1"),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := dialCandidates(ctx, "tcp", port, ips)
	if err != nil || conn == nil {
		t.Fatalf("候选全部可连时应成功: %v", err)
	}
	defer conn.Close()

	deadline := time.Now().Add(2 * time.Second)
	for accepted.Load() < 4 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if accepted.Load() != 4 {
		t.Fatalf("服务端收到的连接数不对: 期望 4，实际 %d", accepted.Load())
	}

	// 除返回给调用方的 1 条连接外，其余 3 条都必须很快收到关闭
	for i := 0; i < 3; i++ {
		select {
		case <-closedCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("只收到了 %d 条败者连接的关闭通知，其余连接泄漏了", i)
		}
	}
	// 胜者连接不应被误关
	select {
	case <-closedCh:
		t.Fatal("返回给调用方的连接被错误关闭了")
	case <-time.After(150 * time.Millisecond):
	}
	conn.Close()
	select {
	case <-closedCh:
	case <-time.After(time.Second):
		t.Fatal("调用方关闭后服务端未收到 EOF")
	}
}
