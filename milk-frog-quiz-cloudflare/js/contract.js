/* 冻结契约：由编排者裁定，UI 与引擎共同依赖。禁止单方修改。 */
window.MILK_FROG_WEIGHTS = Object.freeze({ pose: 0.6, appearance: 0.4 });

window.MILK_FROG_STORAGE = Object.freeze({
  leaderboardKey: 'milkfrog.leaderboard.v1',
  nicknameKey: 'milkfrog.nickname.v1',
  maxEntries: 100
});

window.MILK_FROG_POSES = Object.freeze([
  { id:'split_think',   image:'assets/poses/01_split_think.png',  name:'一字马思考', emoji:'🤸', difficulty:3, requires:'full',  measures:['legSpread','kneeStraight','handToChin','torsoUpright'], tip:'坐在地上把腿打开，手托下巴——打开一点就够啦' },
  { id:'heart_hands',   image:'assets/poses/02_heart_hands.png',  name:'双手交叉比心', emoji:'💛', difficulty:2, requires:'upper', measures:['wristsCloseHigh','elbowOut','fingersDown'], tip:'两手在胸前交叠，手指朝下' },
  { id:'belly_laugh',   image:'assets/poses/03_belly_laugh.png',  name:'捧腹大笑', emoji:'🤣', difficulty:1, requires:'upper', measures:['handsOnHipFront','torsoLean'], tip:'双手捂住肚子，身体往前倾一点' },
  { id:'horse_palm',    image:'assets/poses/04_horse_palm.png',   altImage:'assets/poses/12_horse_push.png', name:'马步推掌', emoji:'🥋', difficulty:2, requires:'full', measures:['horseStance','palmPush','elbowStraight'], tip:'马步下蹲，一手推出' },
  { id:'stand_belly',   image:'assets/poses/05_stand_belly.png',  name:'站立捧肚', emoji:'🧍', difficulty:1, requires:'full', measures:['handsOnBelly','torsoUpright','kneeStraight'], tip:'站直，双手捧住肚子' },
  { id:'thumbs_up',     image:'assets/poses/06_thumbs_up.png',    name:'盘腿点赞', emoji:'👍', difficulty:2, requires:'full', measures:['crossLeg','hipLow','handAboveShoulder'], tip:'盘腿坐下，一只手举起来' },
  { id:'prone_chin',    image:'assets/poses/07_prone_chin.png',   name:'趴地托腮', emoji:'🐸', difficulty:2, requires:'floor', measures:['bodyHorizontal','handOnFace','elbowSupport'], tip:'趴下，手托下巴（可把手机放低拍）' },
  { id:'peace_tongue',  image:'assets/poses/08_peace_tongue.png', name:'剪刀手', emoji:'✌️', difficulty:1, requires:'upper', measures:['handBesideFace','elbowOut'], tip:'手在脸旁举起，手肘往两边张开' },
  { id:'kneel_tongue',  image:'assets/poses/09_kneel_tongue.png', name:'跪坐撑地', emoji:'🙇', difficulty:2, requires:'full', measures:['hipLow','handsOnFloor'], tip:'坐低一点，双手撑到地上' },
  { id:'side_lying',    image:'assets/poses/10_side_lying.png',   name:'侧躺托腮', emoji:'😴', difficulty:2, requires:'floor', measures:['bodyHorizontal','handNearEar','legsStacked'], tip:'侧躺，手托腮' },
  { id:'surprise_kick', image:'assets/poses/11_surprise_kick.png',name:'惊讶踢腿', emoji:'😲', difficulty:2, requires:'full', measures:['legAboveHip','armsUp'], tip:'踢起一条腿，双手举起' }
]);
