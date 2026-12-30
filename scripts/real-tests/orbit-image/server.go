// A tiny service for orbit.mjs: answers over UDP and HTTP with its version and keeps a note in /data.
package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
)

var version = "dev"

const note = "/data/note"

func main() {
	if version == "broken" {
		// The worst kind of update: it damages the data first and then doesn't run.
		_ = os.WriteFile(note, []byte("spoiled"), 0o644)
		fmt.Println("this version can't start")
		os.Exit(1)
	}
	udp, err := net.ListenPacket("udp", ":9000")
	if err != nil {
		panic(err)
	}
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil {
				panic(err)
			}
			_, _ = udp.WriteTo([]byte(version+":"+string(buf[:n])), from)
		}
	}()
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			b, _ := io.ReadAll(r.Body)
			if err := os.WriteFile(note, b, 0o644); err != nil {
				panic(err)
			}
			fmt.Println("note changed")
			return
		}
		b, _ := os.ReadFile(note)
		fmt.Fprintf(w, "%s|%s|secret of %d characters", version, b, len(os.Getenv("TOKEN")))
	})
	fmt.Println("ready, version", version)
	panic(http.ListenAndServe(":8080", nil))
}
