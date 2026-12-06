const router = require('express').Router();
const ctrl   = require('../controllers/repaymentController');
const { authenticate } = require('../middleware/auth');

router.use(authenticate);

router.get('/',              ctrl.getAll);
router.get('/loan/:loanId',  ctrl.getByLoan);
router.get('/:id',           ctrl.getOne);
router.post('/',             ctrl.create);
router.put('/:id',           ctrl.update);   // admin (super admin) only — enforced in controller
router.delete('/:id',        ctrl.remove);   // admin (super admin) only — enforced in controller

module.exports = router;
