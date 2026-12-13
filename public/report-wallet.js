const asset = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const recipient = "0x9bf9be52795b16b15984cb031ba26a8718a05737";
const fields = spec => spec.map(([name,type])=>({name,type}));

export async function signPayment(challenge,wallet) {
  const terms = challenge.accepts[0];
  if (challenge.x402Version!==2 || terms.scheme!=="exact" || terms.network!=="eip155:8453" ||
      terms.asset!==asset || terms.payTo!==recipient || terms.amount!=="1000000" ||
      terms.extra.name!=="USD Coin" || terms.extra.version!=="2") throw Error("Unexpected payment terms");
  const [from] = await wallet.request({method:"eth_requestAccounts"});
  if (Number(await wallet.request({method:"eth_chainId"}))!==8453)
    await wallet.request({method:"wallet_switchEthereumChain",params:[{chainId:"0x2105"}]});
  if (!from || Number(await wallet.request({method:"eth_chainId"}))!==8453) throw Error("Base required");
  const now = Math.floor(Date.now()/1000);
  const authorization = {from,to:recipient,value:terms.amount,validAfter:String(now-60),
    validBefore:String(now+240),nonce:"0x"+Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("")};
  const typed = {
    domain:{name:"USD Coin",version:"2",chainId:8453,verifyingContract:asset},
    types:{
      EIP712Domain:fields([["name","string"],["version","string"],["chainId","uint256"],["verifyingContract","address"]]),
      TransferWithAuthorization:fields([["from","address"],["to","address"],["value","uint256"],
        ["validAfter","uint256"],["validBefore","uint256"],["nonce","bytes32"]])
    },
    primaryType:"TransferWithAuthorization",message:authorization
  };
  const signature = await wallet.request({method:"eth_signTypedData_v4",params:[from,JSON.stringify(typed)]});
  return btoa(JSON.stringify({x402Version:2,resource:challenge.resource,accepted:terms,payload:{signature,authorization}}));
}
