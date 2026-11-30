-- Print the user's own Contacts card handles, one per line: "name<TAB>x", "phone<TAB>v", "email<TAB>v".
-- "my card" is the Contacts card the user has marked as their own; "value of p" is the raw phone string.
tell application "Contacts"
	set c to my card
	set out to "name" & tab & (name of c)
	repeat with p in (phones of c)
		set out to out & linefeed & "phone" & tab & (value of p)
	end repeat
	repeat with e in (emails of c)
		set out to out & linefeed & "email" & tab & (value of e)
	end repeat
end tell
return out
