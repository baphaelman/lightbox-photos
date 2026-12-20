// Puts files on the clipboard (as Finder does) so Messages, Mail and Finder paste all of them.
// The clipboard only holds on to several files once another app has read them, so this stays
// running until Lightbox has read them back (it stops it then), the clipboard changes, or 30 s pass.
import AppKit

let paths = Array(CommandLine.arguments.dropFirst())
let pb = NSPasteboard.general
pb.clearContents()
guard pb.writeObjects(paths.map { URL(fileURLWithPath: $0) as NSURL }) else { print("no"); exit(1) }
print("ok")
fflush(stdout)
let mine = pb.changeCount
let end = Date().addingTimeInterval(30)
while Date() < end && pb.changeCount == mine {
    RunLoop.current.run(until: Date().addingTimeInterval(0.25))
}
