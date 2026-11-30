package ws

import (
	"net"
	"testing"
	"time"

	"github.com/Innovits/RoomCast/ws/outgoing"
	"github.com/rs/xid"
	"github.com/stretchr/testify/require"
)

type fakeRooms struct {
	rotate  bool
	rotated int
}

func (f *fakeRooms) HasRoom(string) bool                      { return true }
func (f *fakeRooms) CheckCode(_, code string) bool            { return code == "123456" }
func (f *fakeRooms) CheckDisplayKey(_, key string) bool       { return key == "key" }
func (f *fakeRooms) CurrentCode(string) string                { return "123456" }
func (f *fakeRooms) RotateCodes() bool                        { return f.rotate }
func (f *fakeRooms) CanPresent(string, net.IP) (bool, string) { return true, "" }
func (f *fakeRooms) CodeWait(string) time.Duration            { return 0 }
func (f *fakeRooms) CodeFailed(string) time.Duration          { return 0 }
func (f *fakeRooms) RotateCode(string) (string, error) {
	f.rotated++
	return "654321", nil
}

func testRoom(managed ManagedRooms) (*Rooms, *Room, *User, *User) {
	rooms := &Rooms{Rooms: map[string]*Room{}, connected: map[xid.ID]string{}, managed: managed}
	room := &Room{ID: "boardroom", Users: map[xid.ID]*User{}, Sessions: map[xid.ID]*RoomSession{}, Grants: map[xid.ID]int64{}, Volume: 100}
	rooms.Rooms[room.ID] = room
	add := func(role Role) *User {
		u := &User{ID: xid.New(), Role: role, Name: string(role), _write: make(chan outgoing.Message, 50)}
		room.Users[u.ID] = u
		rooms.connected[u.ID] = room.ID
		return u
	}
	return rooms, room, add(RoleShare), add(RoleView)
}

func TestSessionEndRotatesCodeAndSignsOutPresenters(t *testing.T) {
	managed := &fakeRooms{rotate: true}
	rooms, room, presenter, display := testRoom(managed)
	room.Used = true
	room.sessionToken = 7

	// A stale timer must not end the session.
	require.NoError(t, (&sessionEnded{RoomID: room.ID, Token: 6}).Execute(rooms, ClientInfo{}))
	require.Equal(t, 0, managed.rotated)

	require.NoError(t, (&sessionEnded{RoomID: room.ID, Token: 7}).Execute(rooms, ClientInfo{}))
	require.Equal(t, 1, managed.rotated)
	require.NotContains(t, room.Users, presenter.ID, "presenter signed out")
	require.Contains(t, room.Users, display.ID, "display stays connected")
	require.False(t, room.Used)
}

func TestSessionEndKeepsRoomWhileSharing(t *testing.T) {
	managed := &fakeRooms{rotate: true}
	rooms, room, presenter, _ := testRoom(managed)
	room.Used = true
	presenter.Streaming = true
	require.NoError(t, (&sessionEnded{RoomID: room.ID, Token: 0}).Execute(rooms, ClientInfo{}))
	require.Equal(t, 0, managed.rotated)
	require.Contains(t, room.Users, presenter.ID)
}

func TestQueueSlots(t *testing.T) {
	rooms, room, _, _ := testRoom(&fakeRooms{})
	for i := 0; i < MaxStreams; i++ {
		u := &User{ID: xid.New(), Role: RoleShare, Streaming: true, _write: make(chan outgoing.Message, 50)}
		room.Users[u.ID] = u
	}
	require.Equal(t, 0, room.freeSlots())

	waiting := &User{ID: xid.New(), Role: RoleShare, _write: make(chan outgoing.Message, 50)}
	room.Users[waiting.ID] = waiting
	rooms.connected[waiting.ID] = room.ID
	room.Queue = append(room.Queue, waiting.ID)

	// When a presenter stops, the first in the queue gets a reserved slot.
	for _, u := range room.Users {
		if u.Streaming {
			u.Streaming = false
			break
		}
	}
	rooms.Incoming = make(chan ClientMessage, 10)
	room.promote(rooms)
	require.Empty(t, room.Queue)
	require.NotZero(t, room.Grants[waiting.ID])
	require.Equal(t, 0, room.freeSlots(), "the freed slot is reserved")

	room.leaveQueue(waiting.ID)
	require.Equal(t, 1, room.freeSlots())
}

func TestPause(t *testing.T) {
	rooms, room, presenter, display := testRoom(&fakeRooms{})
	presenter.Streaming = true

	require.NoError(t, (&Pause{Mode: "black"}).Execute(rooms, ClientInfo{ID: presenter.ID}))
	require.Equal(t, "black", presenter.Paused)
	require.NoError(t, (&Pause{Mode: "rainbow"}).Execute(rooms, ClientInfo{ID: presenter.ID}))
	require.Equal(t, "black", presenter.Paused, "unknown modes are ignored")
	require.NoError(t, (&Pause{Mode: "freeze"}).Execute(rooms, ClientInfo{ID: display.ID}))
	require.Empty(t, display.Paused, "only presenters that are sharing can pause")

	room.stopSharing(rooms, presenter.ID)
	require.Empty(t, presenter.Paused, "stopping the share ends the pause")
}

type fakeTurn struct{ disallowed []string }

func (f *fakeTurn) Credentials(id string, _ net.IP) (string, string) { return id, "pw" }
func (f *fakeTurn) Disallow(username string)                         { f.disallowed = append(f.disallowed, username) }

func TestDisconnectClosesSessions(t *testing.T) {
	rooms, room, _, _ := testRoom(&fakeRooms{})
	rooms.turnServer = &fakeTurn{}
	room.Users = map[xid.ID]*User{}
	add := func(role Role) (*User, chan outgoing.Message) {
		ch := make(chan outgoing.Message, 50)
		u := &User{ID: xid.New(), Role: role, _write: ch}
		room.Users[u.ID] = u
		rooms.connected[u.ID] = room.ID
		return u, ch
	}
	presenter, toPresenter := add(RoleShare)
	display, _ := add(RoleView)
	other, toOther := add(RoleView)
	presenter.Streaming = true
	sDisplay, sOther := xid.New(), xid.New()
	room.Sessions[sDisplay] = &RoomSession{Host: presenter.ID, Client: display.ID}
	room.Sessions[sOther] = &RoomSession{Host: presenter.ID, Client: other.ID}

	// The display goes away: only its session ends and the presenter is told.
	(&Disconnected{}).disconnect(rooms, display.ID, make(chan outgoing.Message, 1))
	require.NotContains(t, room.Sessions, sDisplay)
	require.Contains(t, room.Sessions, sOther)
	require.Contains(t, drain(toPresenter), outgoing.Message(outgoing.EndShare(sDisplay)))

	// The presenter goes away: the remaining display is told to drop the stream.
	(&Disconnected{}).disconnect(rooms, presenter.ID, make(chan outgoing.Message, 1))
	require.Empty(t, room.Sessions)
	require.Contains(t, drain(toOther), outgoing.Message(outgoing.EndShare(sOther)))
}

func drain(ch chan outgoing.Message) (msgs []outgoing.Message) {
	for len(ch) > 0 {
		msgs = append(msgs, <-ch)
	}
	return msgs
}
