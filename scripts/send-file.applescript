-- usage: osascript send-file.applescript <file-under-~/Library/Messages/Attachments> <target>
-- The caller has
-- already copied the file under ~/Library/Messages/Attachments/agent-send/ (Messages cannot read files
-- outside its own folder: error 25 / transfer_state 6 / an empty bubble).
on run argv
	set p to item 1 of argv
	set target to item 2 of argv
	set f to (POSIX file p) as alias
	tell application "Messages"
		if target contains ";" then
			send f to chat id target
			return "accepted chat " & target
		else if exists chat id ("any;-;" & target) then
			send f to chat id ("any;-;" & target)
			return "accepted chat any;-;" & target
		else
			set svc to 1st account whose service type = iMessage
			send f to participant target of svc
		end if
	end tell
	return "accepted new-imessage-chat"
end run
