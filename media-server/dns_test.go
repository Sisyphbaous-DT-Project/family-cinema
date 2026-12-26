package main

import (
	"context"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

// 受控拨号：第 1 条立即成功，后 3 条无视取消信号延迟才返回成功（真实模拟拨号竞态里的迟到连接）。
// 验证返回给调用方的胜者连接保留，3 条迟到的败者连接全部被客户端关闭（不泄漏）。
func TestDialCandidatesClosesLosingConns(t *testing.T) {
	oldDial := dialCandidateIP
	defer func() { dialCandidateIP = oldDial }()

	clients := make([]net.Conn, 4)
	servers := make([]net.Conn, 4)
	closedCh := make(chan int, 4)
	for i := 0; i < 4; i++ {
		c, s := net.Pipe()
		clients[i], servers[i] = c, s
		go func(idx int, sc net.Conn) {
			io.Copy(io.Discard, sc)
			sc.Close()
			closedCh <- idx
		}(i, s)
	}

	var calls atomic.Int32
	dialCandidateIP = func(ctx context.Context, network, address string) (net.Conn, error) {
		n := int(calls.Add(1)) - 1
		if n > 0 {
			// 故意不监听 ctx.Done()：模拟拨号在取消发出之后才完成、建立迟到连接
			time.Sleep(60 * time.Millisecond)
		}
		return clients[n], nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := dialCandidates(ctx, "tcp", "443", []net.IP{
		net.ParseIP("127.0.0.1"), net.ParseIP("127.0.0.1"),
		net.ParseIP("127.0.0.1"), net.ParseIP("127.0.0.1"),
	})
	if err != nil || conn != clients[0] {
		t.Fatalf("应立即返回第 1 个胜出的连接: conn=%v err=%v", conn, err)
	}
	defer conn.Close()

	// 3 条迟到的连接必须在 2 秒内全部收到对端关闭（被 dialCandidates 关闭）
	seen := map[int]bool{}
	for i := 0; i < 3; i++ {
		select {
		case idx := <-closedCh:
			seen[idx] = true
		case <-time.After(2 * time.Second):
			t.Fatalf("迟到连接未全部关闭（泄漏），目前只收到 %v", seen)
		}
	}
	if seen[0] {
		t.Fatal("胜出的第 0 号连接被错误关闭了")
	}

	// 胜者连接仍在正常存活，不被误关
	select {
	case idx := <-closedCh:
		t.Fatalf("额外关闭了连接 %d，胜者连接应保持打开", idx)
	case <-time.After(80 * time.Millisecond):
	}
	conn.Close()
	select {
	case idx := <-closedCh:
		if idx != 0 {
			t.Fatalf("预期最后关闭第 0 号连接，实际关闭 %d", idx)
		}
	case <-time.After(time.Second):
		t.Fatal("调用方关闭后第 0 号连接未关闭")
	}
}
