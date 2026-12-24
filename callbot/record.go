// Call voicemail: records the caller's AUDIO only (never their video), and only after they were told.
// Order: text notice in the chat -> answer -> spoken notice -> saved clip -> beep -> record.
// The notice cannot be switched off. If the text notice cannot be sent, nothing is recorded.
package main

import (
	"context"
	_ "embed"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/polymorfa/hypermeow/proto/waE2E"
	"github.com/polymorfa/hypermeow/types"
	"github.com/purpshell/meowcaller"
	"google.golang.org/protobuf/proto"
)

//go:embed notice.wav
var noticeWav []byte

//go:embed beep.wav
var beepWav []byte

const (
	maxRecord  = 60 * time.Second
	recordText = "🔴 This call will be recorded (audio only). If you do not agree, please hang up.\n" +
		"🔴 මෙම ඇමතුම පටිගත කරනු ලැබේ (හඬ පමණි). එකඟ නොවේ නම් කරුණාකර ඇමතුම විසන්ධි කරන්න."
)

// warnCaller sends the written notice. Recording is allowed only when this succeeds.
func (s *session) warn(to types.JID) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_, err := s.cli.SendMessage(ctx, to, &waE2E.Message{Conversation: proto.String(recordText)})
	if err != nil {
		log.Printf("[%s] recording notice not sent, this call will NOT be recorded: %v", s.id, err)
	}
	return err == nil
}

// recorder wraps the library's WAV sink. The call engine and our own code may both close it.
type recorder struct {
	mu      sync.Mutex
	sink    meowcaller.AudioSink
	name    string
	samples int
	closed  bool
}

func (r *recorder) WriteFrame(f []float32) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.samples >= int(maxRecord/time.Second)*meowcaller.SampleRate {
		return nil
	}
	r.samples += len(f)
	return r.sink.WriteFrame(f)
}

func (r *recorder) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return nil
	}
	r.closed = true
	return r.sink.Close()
}

// recording holds the recorder of one call, if it got as far as the beep.
type recording struct {
	mu   sync.Mutex
	r    *recorder
	done bool
}

// finish closes the file and returns its name, or "" when there is nothing worth sending.
func (rc *recording) finish(dir string) string {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	rc.done = true
	if rc.r == nil {
		return ""
	}
	r := rc.r
	rc.r = nil
	_ = r.Close()
	if r.samples < meowcaller.SampleRate { // under 1 second
		_ = os.Remove(filepath.Join(dir, r.name))
		return ""
	}
	return r.name
}

func (m *manager) recDir() string { return filepath.Join(m.dir, "rec") }

// cleanRecordings removes files the Node bot never picked up.
func (m *manager) cleanRecordings() {
	files, _ := os.ReadDir(m.recDir())
	for _, f := range files {
		if info, err := f.Info(); err == nil && time.Since(info.ModTime()) > 24*time.Hour {
			_ = os.Remove(filepath.Join(m.recDir(), f.Name()))
		}
	}
}

func playBytes(ctx context.Context, call *meowcaller.Call, data []byte) bool {
	f, err := os.CreateTemp("", "callbot-notice-*.wav")
	if err != nil {
		return false
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	f.Close()
	if err != nil {
		return false
	}
	playAudio(ctx, call, f.Name(), false)
	return ctx.Err() == nil
}

// voicemail runs instead of play() when recording is on.
func (s *session) voicemail(ctx context.Context, cancel context.CancelFunc, call *meowcaller.Call, rc *recording, audioPath, videoPath string, restart, finished *int32) {
	if !playBytes(ctx, call, noticeWav) {
		return // the notice could not be played: do not record
	}
	if audioPath != "" || videoPath != "" {
		// the saved clip plays once, without hanging up; play() cancels only its own context
		clipCtx, clipCancel := context.WithCancel(ctx)
		s.play(clipCtx, clipCancel, call, Config{}, audioPath, videoPath, restart, finished)
		if ctx.Err() != nil || !playBytes(ctx, call, beepWav) {
			return
		}
	}

	if err := os.MkdirAll(s.m.recDir(), 0o700); err != nil {
		log.Printf("[%s] recording folder: %v", s.id, err)
	}
	s.m.cleanRecordings()
	name := s.id + "-" + time.Now().Format("20060102-150405.000") + ".wav"
	sink, err := meowcaller.WAVRecorder(filepath.Join(s.m.recDir(), name))
	if err != nil {
		log.Printf("[%s] cannot record: %v", s.id, err)
	} else {
		rc.mu.Lock()
		if rc.done { // the call already ended
			_ = sink.Close()
			_ = os.Remove(filepath.Join(s.m.recDir(), name))
		} else {
			rc.r = &recorder{sink: sink, name: name}
			call.Receive(rc.r)
		}
		rc.mu.Unlock()
		select {
		case <-time.After(maxRecord):
		case <-ctx.Done():
			return
		}
	}
	atomic.StoreInt32(finished, 1)
	if err := call.Hangup(); err != nil {
		log.Printf("[%s] hangup: %v", s.id, err)
	}
	cancel()
}
