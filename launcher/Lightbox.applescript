-- Starts the Lightbox photo organizer (if it isn't running) and opens it in the browser.
-- Also answers lightbox:// links, so the start page's button can launch it in one click.
on run
	set atLogin to false
	try
		do shell script "test -f /tmp/lightbox-login && rm -f /tmp/lightbox-login"
		set atLogin to true
	end try
	startServer()
	if not atLogin then open location "http://localhost:4747"
	quit
end run

-- From the start page: just start the server; the page opens Lightbox by itself.
on open location theURL
	startServer()
	quit
end open location

on startServer()
	set isUp to true
	try
		do shell script "curl -s -m 2 -o /dev/null http://localhost:4747/api/job"
	on error
		set isUp to false
	end try
	if not isUp then
		-- only the server itself goes in the background, with nothing left connected to this app, or it never quits
		do shell script "exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-; cd \"$HOME/Desktop/Coding/lightbox\" || exit 1; PATH=/opt/homebrew/bin:/usr/bin:/bin nohup /usr/bin/python3 server.py < /dev/null >> \"$HOME/Library/Logs/lightbox.log\" 2>&1 &"
		repeat 40 times
			try
				do shell script "curl -s -m 1 -o /dev/null http://localhost:4747/api/job"
				exit repeat
			end try
			delay 0.5
		end repeat
	end if
end startServer
