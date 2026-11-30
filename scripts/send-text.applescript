-- usage: osascript send-text.applescript <message-file> <target>
-- <target> is a chat id ("any;-;+15550100001", "any;+;chat123...") or a +E164 phone / email handle.
-- The text is read
-- from a file so it never appears on a command line. The caller already stripped trailing newlines.
-- Routing: a chat id is used as is. For a handle, an existing 1:1 chat ("any;-;<handle>") is preferred
-- so Messages keeps that chat's service (RCS/SMS for Android contacts; forcing iMessage there stores
-- error 22 while "send" still returns). Only with no existing chat do we start a new iMessage chat.
on run argv
	set msgFile to item 1 of argv
	set target to item 2 of argv
	set msg to read POSIX file msgFile as «class utf8»
	if msg is "" then error "empty message"
	tell application "Messages"
		if target contains ";" then
			send msg to chat id target
			return "accepted chat " & target
		end if
		set chatId to "any;-;" & target
		if exists chat id chatId then
			send msg to chat id chatId
			return "accepted chat " & chatId
		end if
		set svc to 1st account whose service type = iMessage
		send msg to participant target of svc
	end tell
	return "accepted new-imessage-chat"
end run
