"""Convert Maia weights (lc0 .pb.gz) to the ONNX layout the arena expects.
usage: pip install numpy onnx grpcio-tools; python convert_maia.py maia-1200.pb.gz out.onnx
net.proto (LeelaChessZero/lczero-common) and policy_map.h (lc0) are downloaded on first run."""
import gzip, os, re, subprocess, sys, urllib.request
import numpy as np, onnx
from onnx import TensorProto as T, helper as H, numpy_helper

FILES = {
    "net.proto": "https://raw.githubusercontent.com/LeelaChessZero/lczero-common/master/proto/net.proto",
    "policy_map.h": "https://raw.githubusercontent.com/LeelaChessZero/lc0/master/src/neural/tables/policy_map.h",
}
for name, url in FILES.items():
    if not os.path.exists(name):
        urllib.request.urlretrieve(url, name)
subprocess.run([sys.executable, "-m", "grpc_tools.protoc", "-I.", "--python_out=.", "net.proto"], check=True)
sys.path.insert(0, ".")
import net_pb2

net = net_pb2.Net()
net.ParseFromString(gzip.open(sys.argv[1]).read())
w = net.weights
C = len(w.input.bn_means.params) // 2
nodes, inits = [], []

def arr(layer, shape):
    u = np.frombuffer(layer.params, dtype="<u2").astype(np.float32)
    return (layer.min_val + (layer.max_val - layer.min_val) * u / 65535.0).astype(np.float32).reshape(shape)

def const(value):
    name = f"c{len(inits)}"
    inits.append(numpy_helper.from_array(np.asarray(value), name))
    return name

def op(kind, *inputs, out=None, **attrs):
    out = out or f"t{len(nodes)}"
    nodes.append(H.make_node(kind, list(inputs), [out], **attrs))
    return out

def conv(x, block, cin, cout, k, relu=True, scale=None):
    weights = arr(block.weights, (cout, cin, k, k))
    if scale is not None:
        weights = weights * scale
    mean, var = arr(block.bn_means, -1), arr(block.bn_stddivs, -1)
    gamma, beta = arr(block.bn_gammas, -1), arr(block.bn_betas, -1)
    y = op("Conv", x, const(weights), kernel_shape=[k, k], pads=[k // 2] * 4)
    y = op("BatchNormalization", y, const(gamma), const(beta), const(mean), const(var), epsilon=1e-5)
    return op("Relu", y) if relu else y

def fc(x, weights, bias, cin, cout):
    return op("Gemm", x, const(arr(weights, (cout, cin))), const(arr(bias, -1)), transB=1)

# lc0 feeds the 50-move counter (plane 109) divided by 99.
rule50 = np.ones((1, 112, 1, 1), np.float32)
rule50[0, 109] = 1 / 99
x = conv("input", w.input, 112, C, 3, scale=rule50)

for block in w.residual:
    y = conv(x, block.conv1, C, C, 3)
    y = conv(y, block.conv2, C, C, 3, relu=False)
    hidden = len(block.se.b1.params) // 2
    s = op("Flatten", op("GlobalAveragePool", y))
    s = op("Relu", fc(s, block.se.w1, block.se.b1, C, hidden))
    s = fc(s, block.se.w2, block.se.b2, hidden, 2 * C)
    s = op("Reshape", s, const(np.array([-1, 2 * C, 1, 1], np.int64)))
    gamma = op("Slice", s, const(np.array([0])), const(np.array([C])), const(np.array([1])))
    beta = op("Slice", s, const(np.array([C])), const(np.array([2 * C])), const(np.array([1])))
    y = op("Add", op("Mul", y, op("Sigmoid", gamma)), beta)
    x = op("Relu", op("Add", y, x))

# Policy head (convolutional), mapped onto lc0's 1858 move indices.
p = conv(x, w.policy1, C, C, 3)
p = op("Conv", p, const(arr(w.policy.weights, (80, C, 3, 3))), const(arr(w.policy.biases, -1)),
       kernel_shape=[3, 3], pads=[1] * 4)
p = op("Flatten", p)
body = open("policy_map.h").read()
body = body[body.index("kConvPolicyMap[] = {") + 20 : body.index("};")]
table = np.array([int(v) for v in re.findall(r"-?\d+", body)], np.int64)
assert table.size == 73 * 64, table.size  # first 73 of the 80 policy planes
order = np.zeros(1858, np.int64)
for plane_index, move_index in enumerate(table):
    if move_index >= 0:
        order[move_index] = plane_index
op("Gather", p, const(order), axis=1, out="policy")

# Value head: win/draw/loss collapsed to one number (win minus loss).
v = conv(x, w.value, C, 32, 1)
v = op("Flatten", v)
v = op("Relu", fc(v, w.ip1_val_w, w.ip1_val_b, 32 * 64, 128))
v = op("Softmax", fc(v, w.ip2_val_w, w.ip2_val_b, 128, 3), axis=1)
op("MatMul", v, const(np.array([[1.0], [0.0], [-1.0]], np.float32)), out="value")

graph = H.make_graph(
    nodes, "maia",
    [H.make_tensor_value_info("input", T.FLOAT, [None, 112, 8, 8])],
    [H.make_tensor_value_info("policy", T.FLOAT, [None, 1858]),
     H.make_tensor_value_info("value", T.FLOAT, [None, 1])],
    inits,
)
model = H.make_model(graph, opset_imports=[H.make_opsetid("", 17)])
model.ir_version = 9
onnx.checker.check_model(model)
onnx.save(model, sys.argv[2])
print("wrote", sys.argv[2])
