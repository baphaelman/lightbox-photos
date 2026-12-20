// Scene recognition with macOS's built-in Vision models (on this Mac, no internet).
// Usage: classify FILE...   Prints one JSON line per file: {"path": ..., "labels": {label: confidence}, "fp": base64}
// "fp" is Vision's feature print (768 float32s): a fingerprint of how the picture looks, for finding look-alikes.
import Foundation
import Vision

let minConfidence: Float = 0.05
for path in CommandLine.arguments.dropFirst() {
    var out: [String: Any] = ["path": path]
    let req = VNClassifyImageRequest()
    let fpReq = VNGenerateImageFeaturePrintRequest()
    do {
        try VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:]).perform([req, fpReq])
        var labels: [String: Double] = [:]
        for o in req.results ?? [] where o.confidence >= minConfidence {
            labels[o.identifier] = (Double(o.confidence) * 1000).rounded() / 1000
        }
        out["labels"] = labels
        if let fp = fpReq.results?.first as? VNFeaturePrintObservation, fp.elementType == .float {
            out["fp"] = fp.data.base64EncodedString()
        }
    } catch {
        out["error"] = "\(error)"
    }
    let data = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}
