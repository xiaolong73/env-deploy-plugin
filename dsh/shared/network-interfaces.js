// 网桥、overlay 和虚拟网卡不是业务网卡：docker0 的 172.17.0.1 只会污染机器清单。
export const interfaceName = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/
const virtualInterface = /^(?:lo$|docker|br-[0-9a-f]|veth|virbr|cni|flannel|cali|cilium|kube|lxc|lxd|tun|tap|vxlan|dummy)/
export const businessInterface = (name) => interfaceName.test(name ?? '') && !virtualInterface.test(name)
